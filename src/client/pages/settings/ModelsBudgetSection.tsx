/**
 * Settings Group 1: Models & Concurrency Budget (`src/client/pages/settings/ModelsBudgetSection.tsx`).
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type AiBudgetDto,
  type DeciderDto,
  type LlmModelsCatalogDto,
} from "../../api.ts";
import { ModelPicker, resolveModelDisplayInfo } from "../../components/ModelPicker.tsx";
import { Badge } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { AI_TASK_KIND_ZH, labelScopeShort, TIER_ZH } from "../../i18n-labels.ts";

const DECIDER_KIND_OPTIONS: readonly SfSelectOption[] = [
  { value: "distill", label: AI_TASK_KIND_ZH.distill!, hint: "从历史协作与语料中沉淀候选经验" },
  { value: "extract", label: AI_TASK_KIND_ZH.extract!, hint: "对知识库文档分类与提炼摘要" },
  { value: "review", label: AI_TASK_KIND_ZH.review!, hint: "后台复盘与回归核查" },
  { value: "assign", label: AI_TASK_KIND_ZH.assign!, hint: "评估任务与 BOT 职能匹配" },
  { value: "function_candidate", label: AI_TASK_KIND_ZH.function_candidate!, hint: "识别可沉淀为标准技能的重复套路" },
  { value: "taste_distill", label: AI_TASK_KIND_ZH.taste_distill!, hint: "异步分析改后采纳中的写作与协作偏好" },
];

const TIER_OPTIONS: readonly SfSelectOption[] = [
  { value: "fast", label: `${TIER_ZH.fast}（快速/低成本）` },
  { value: "standard", label: `${TIER_ZH.standard}（日常均衡）` },
  { value: "strong", label: `${TIER_ZH.strong}（复杂研判）` },
];

export interface ModelsBudgetSectionProps {
  readonly budgets: readonly AiBudgetDto[];
  readonly deciders: readonly DeciderDto[];
  readonly llmCatalog: LlmModelsCatalogDto | null;
  readonly loadingModels: boolean;
  readonly onReload: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function ModelsBudgetSection(props: ModelsBudgetSectionProps): ReactNode {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [budgetScope, setBudgetScope] = useState("");
  const [budgetLimit, setBudgetLimit] = useState("8");

  const [decKind, setDecKind] = useState("review");
  const [decTier, setDecTier] = useState("standard");
  const [decRef, setDecRef] = useState("model:dsh-default");

  useEffect(() => {
    const globalBudget = props.budgets.find((b) => b.scope === "global");
    if (globalBudget) setBudgetLimit(String(globalBudget.limitUnits));
  }, [props.budgets]);

  const saveBudget = async (): Promise<void> => {
    setBusyKey("budget");
    props.onError(null);
    const normalizedScope = budgetScope.trim() || "global";
    const res = await fetchSuperfish(
      "/settings/budget",
      jsonRequestInit({ scope: normalizedScope, limitUnits: Number(budgetLimit) || 0, actor: "owner" }),
    );
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    props.onNotice(`「${labelScopeShort(normalizedScope)}」后台并发上限已更新为 ${Number(budgetLimit) || 0}。`);
    await props.onReload();
  };

  const addDecider = async (): Promise<void> => {
    if (!decRef.trim()) return;
    setBusyKey("decider");
    props.onError(null);
    const res = await fetchSuperfish(
      "/settings/deciders",
      jsonRequestInit({
        kind: decKind,
        tierTag: decTier,
        targetKind: decRef.startsWith("impl:") ? "impl" : "model",
        targetRef: decRef.trim(),
        enabled: true,
        actor: "owner",
      }),
    );
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    const disp = resolveModelDisplayInfo(decRef.trim(), props.llmCatalog);
    props.onNotice(`已保存「${AI_TASK_KIND_ZH[decKind] ?? decKind}」模型路由 → ${disp.label}。`);
    await props.onReload();
  };

  const toggleDeciderEnabled = async (d: DeciderDto): Promise<void> => {
    setBusyKey(`dec:${d.deciderId}`);
    props.onError(null);
    const res = await fetchSuperfish(
      "/settings/deciders",
      jsonRequestInit({
        deciderId: d.deciderId,
        kind: d.kind,
        tierTag: d.tierTag,
        targetKind: d.targetKind,
        targetRef: d.targetRef,
        enabled: !d.enabled,
        actor: "owner",
      }),
    );
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    props.onNotice(`已${d.enabled ? "停用" : "启用"}「${AI_TASK_KIND_ZH[d.kind] ?? d.kind}」模型路由。`);
    await props.onReload();
  };

  return (
    <>
      <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <strong style={{ fontSize: 14.5 }}>后台并发上限</strong>
        <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
          控制后台同时运行的分析与复盘任务上限，满额自动暂存。
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <input
            className="sf-input"
            style={{ width: 195 }}
            value={budgetScope}
            onChange={(e) => setBudgetScope(e.target.value)}
            placeholder="作用范围（留空默认全局）"
          />
          <input
            className="sf-input sf-num"
            type="number"
            min={0}
            style={{ width: 120 }}
            value={budgetLimit}
            onChange={(e) => setBudgetLimit(e.target.value)}
          />
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            disabled={busyKey === "budget"}
            onClick={() => void saveBudget()}
          >
            保存上限
          </button>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {props.budgets.map((b) => (
            <Badge key={b.scope} tone="accent">
              {labelScopeShort(b.scope)}：{b.limitUnits}
            </Badge>
          ))}
        </div>
      </div>

      <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div>
          <strong style={{ fontSize: 14.5 }}>后台决策模型路由（受控用途枚举）</strong>
          <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>
            按供应商菜单式选择 DSH 已配置模型，为后台知识库分析、语料筛选与复盘任务指定默认路由。
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <SfSelect
            ariaLabel="决策器用途"
            value={decKind}
            options={DECIDER_KIND_OPTIONS}
            onChange={setDecKind}
            style={{ minWidth: 160 }}
          />
          <SfSelect
            ariaLabel="模型档位"
            value={decTier}
            options={TIER_OPTIONS}
            onChange={setDecTier}
            style={{ minWidth: 185 }}
          />
          <ModelPicker
            ariaLabel="选择后台决策模型"
            value={decRef}
            catalog={props.llmCatalog}
            loading={props.loadingModels}
            onChange={setDecRef}
            style={{ flex: 1, minWidth: 230 }}
          />
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            disabled={busyKey === "decider"}
            onClick={() => void addDecider()}
          >
            添加 / 更新
          </button>
        </div>
        {props.deciders.length === 0 ? (
          <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
            当前未指定自定义模型，后台复盘默认跟随 DSH 宿主当前主模型。
          </div>
        ) : (
          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220 }}>
            {props.deciders.map((d) => {
              const disp = resolveModelDisplayInfo(d.targetRef, props.llmCatalog);
              return (
                <div
                  key={d.deciderId}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 10,
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "var(--sf-surface-subtle)",
                    border: "1px solid var(--sf-border)",
                    fontSize: 12.5,
                    opacity: d.enabled ? 1 : 0.65,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                    <strong>{AI_TASK_KIND_ZH[d.kind] ?? d.kind}</strong>
                    <span style={{ color: "var(--sf-ink-3)" }}>· {TIER_ZH[d.tierTag] ?? d.tierTag} →</span>
                    {disp.providerBadge && <Badge tone="accent">{disp.providerBadge}</Badge>}
                    <span style={{ fontWeight: 500 }}>{disp.label}</span>
                    {disp.subLabel && (
                      <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                        ({disp.subLabel})
                      </span>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    <Badge tone={d.enabled ? "ok" : "neutral"}>{d.enabled ? "已启用" : "已停用"}</Badge>
                    <button
                      type="button"
                      className="sf-btn"
                      style={{ padding: "3px 8px", fontSize: 11.5 }}
                      disabled={busyKey === `dec:${d.deciderId}`}
                      onClick={() => void toggleDeciderEnabled(d)}
                    >
                      {d.enabled ? "停用" : "启用"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
