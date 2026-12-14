/**
 * Settings Group 1: Models & Concurrency Budget (`src/client/pages/settings/ModelsBudgetSection.tsx`).
 *
 * v2.6 routing semantics (owner decision): a route is either **edited in place**
 * or **deleted** — there is deliberately no 「停用 / 启用」 state any more. Disabled
 * rows used to be invisible dead weight (a task scheduler that skipped them), which
 * made the human think a route existed while nothing was actually routed. Deleting
 * is a真去除 with an explicit two-step confirmation, and editing keeps the same
 * `deciderId` so queued tasks never lose their binding.
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  superfishApi,
  type AiBudgetDto,
  type DeciderDto,
  type LlmModelsCatalogDto,
} from "../../api.ts";
import { ModelPicker, resolveModelDisplayInfo } from "../../components/ModelPicker.tsx";
import { Badge, InlineConfirmButton } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { AI_TASK_KIND_ZH, labelScopeShort, TIER_ZH } from "../../i18n-labels.ts";

/** Must stay byte-identical to the backend `DECIDER_KINDS` (8 controlled purposes). */
const DECIDER_KIND_OPTIONS: readonly SfSelectOption[] = [
  { value: "distill", label: AI_TASK_KIND_ZH.distill!, hint: "从历史协作与语料中沉淀候选经验" },
  { value: "extract", label: AI_TASK_KIND_ZH.extract!, hint: "对知识库文档分类与提炼摘要" },
  { value: "review", label: AI_TASK_KIND_ZH.review!, hint: "后台复盘与回归核查" },
  { value: "assign", label: AI_TASK_KIND_ZH.assign!, hint: "评估任务与 BOT 职能匹配" },
  { value: "function_candidate", label: AI_TASK_KIND_ZH.function_candidate!, hint: "识别可沉淀为标准技能的重复套路" },
  { value: "taste_distill", label: AI_TASK_KIND_ZH.taste_distill!, hint: "异步分析改后采纳中的写作与协作偏好" },
  { value: "function_draft", label: AI_TASK_KIND_ZH.function_draft!, hint: "为需要迭代的职能起草修订草案" },
  { value: "memory_consolidate", label: AI_TASK_KIND_ZH.memory_consolidate!, hint: "记忆去重归并并打磨职能边界" },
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
  // In-place editing: a non-null id means the form below edits that row.
  const [editingDeciderId, setEditingDeciderId] = useState<string | null>(null);
  // At most one row may sit in the two-step delete confirmation at a time.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    const globalBudget = props.budgets.find((b) => b.scope === "global");
    if (globalBudget) setBudgetLimit(String(globalBudget.limitUnits));
  }, [props.budgets]);

  const resetDeciderForm = (): void => {
    setEditingDeciderId(null);
    setDecKind("review");
    setDecTier("standard");
    setDecRef("model:dsh-default");
  };

  const startEditDecider = (d: DeciderDto): void => {
    setConfirmDeleteId(null);
    setEditingDeciderId(d.deciderId);
    setDecKind(d.kind);
    setDecTier(d.tierTag);
    setDecRef(d.targetRef);
  };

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

  const saveDecider = async (): Promise<void> => {
    if (!decRef.trim()) return;
    const isUpdating = editingDeciderId !== null;
    setBusyKey("decider");
    props.onError(null);
    const res = await fetchSuperfish(
      "/settings/deciders",
      jsonRequestInit({
        ...(isUpdating ? { deciderId: editingDeciderId } : {}),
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
    props.onNotice(
      `${isUpdating ? "已更新" : "已保存"}「${AI_TASK_KIND_ZH[decKind] ?? decKind}」模型路由 → ${disp.label}。`,
    );
    resetDeciderForm();
    await props.onReload();
  };

  const deleteDecider = async (d: DeciderDto): Promise<void> => {
    setBusyKey(`del:${d.deciderId}`);
    props.onError(null);
    const res = await superfishApi.deleteDecider(d.deciderId);
    setBusyKey(null);
    setConfirmDeleteId(null);
    if (!res.ok) {
      props.onError(
        res.code === "DECIDER_IN_USE"
          ? {
              code: res.code,
              message: "该模型路由正被一个后台任务使用（分析 / 复盘 / 记忆整理正在进行），请等它跑完再删除。",
            }
          : { code: res.code, message: `删除模型路由失败：${res.message}` },
      );
      return;
    }
    if (editingDeciderId === d.deciderId) resetDeciderForm();
    props.onNotice(
      `已删除「${AI_TASK_KIND_ZH[d.kind] ?? d.kind}」· ${TIER_ZH[d.tierTag] ?? d.tierTag} 的模型路由，后续同类任务将回落到 DSH 默认模型。`,
    );
    await props.onReload();
  };

  const isEditing = editingDeciderId !== null;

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
            按供应商菜单式选择 DSH 已配置模型，为后台知识库分析、语料筛选与复盘任务指定默认路由；路由可直接编辑或删除。
          </div>
        </div>

        {isEditing && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
              padding: "7px 11px",
              borderRadius: 8,
              background: "var(--sf-accent-soft)",
              border: "1px solid var(--sf-accent-border)",
              fontSize: 12.5,
              color: "var(--sf-accent)",
            }}
          >
            <span>
              正在编辑「{AI_TASK_KIND_ZH[decKind] ?? decKind}」路由，保存后立即生效（同一条路由，不会产生重复项）。
            </span>
            <button
              type="button"
              className="sf-btn"
              style={{ fontSize: 11.5, padding: "2px 8px" }}
              onClick={resetDeciderForm}
            >
              取消编辑
            </button>
          </div>
        )}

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
            onClick={() => void saveDecider()}
          >
            {busyKey === "decider" ? "保存中…" : isEditing ? "保存更新" : "添加路由"}
          </button>
          {props.loadingModels && !props.llmCatalog && (
            <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>模型目录加载中…</span>
          )}
        </div>

        {props.deciders.length === 0 ? (
          <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
            当前未指定自定义模型，后台复盘默认跟随 DSH 宿主当前主模型。
          </div>
        ) : (
          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 260 }}>
            {props.deciders.map((d) => {
              const disp = resolveModelDisplayInfo(d.targetRef, props.llmCatalog);
              const rowEditing = editingDeciderId === d.deciderId;
              const deleting = busyKey === `del:${d.deciderId}`;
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
                    background: rowEditing ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                    border: `1px solid ${rowEditing ? "var(--sf-accent)" : "var(--sf-border)"}`,
                    fontSize: 12.5,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                    <strong>{AI_TASK_KIND_ZH[d.kind] ?? d.kind}</strong>
                    {rowEditing && <Badge tone="accent">正在编辑</Badge>}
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
                    <button
                      type="button"
                      className="sf-btn"
                      style={{ padding: "3px 8px", fontSize: 11.5 }}
                      disabled={deleting || rowEditing}
                      onClick={() => startEditDecider(d)}
                    >
                      {rowEditing ? "编辑中" : "编辑"}
                    </button>
                    <InlineConfirmButton
                      label="删除"
                      confirmLabel="确认删除"
                      busyLabel="删除中…"
                      cancelLabel="取消"
                      busy={deleting}
                      confirming={confirmDeleteId === d.deciderId}
                      onConfirmingChange={(next) =>
                        setConfirmDeleteId(next ? d.deciderId : null)
                      }
                      onConfirm={() => deleteDecider(d)}
                      buttonStyle={{ padding: "3px 8px", fontSize: 11.5 }}
                    />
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
