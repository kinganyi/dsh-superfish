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
import { SfLoading } from "../../components/SfLoading.tsx";
import { SfSelect, type SfSelectOption } from "../../components/ui/SfSelect.tsx";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfInput } from "../../components/ui/SfInput.tsx";
import { AI_TASK_KIND_ZH, labelScopeShort, TIER_ZH } from "../../i18n-labels.ts";

/** Must stay byte-identical to the backend `DECIDER_KINDS` (8 controlled purposes). */
const DECIDER_KIND_OPTIONS: readonly SfSelectOption[] = [
  { value: "distill", label: AI_TASK_KIND_ZH.distill!, hint: "从历史协作中提炼候选经验" },
  { value: "extract", label: AI_TASK_KIND_ZH.extract!, hint: "对知识库文档分类与提炼摘要" },
  { value: "review", label: AI_TASK_KIND_ZH.review!, hint: "复盘历史任务并检查结果" },
  { value: "assign", label: AI_TASK_KIND_ZH.assign!, hint: "评估任务与 BOT 职能匹配" },
  { value: "function_candidate", label: AI_TASK_KIND_ZH.function_candidate!, hint: "识别可复用为标准职能的重复做法" },
  { value: "taste_distill", label: AI_TASK_KIND_ZH.taste_distill!, hint: "分析改动被采纳的原因，提炼偏好" },
  { value: "function_draft", label: AI_TASK_KIND_ZH.function_draft!, hint: "为需要迭代的职能起草修订草案" },
  { value: "memory_consolidate", label: AI_TASK_KIND_ZH.memory_consolidate!, hint: "整理重复记忆，明确职能分工" },
];

const TIER_OPTIONS: readonly SfSelectOption[] = [
  { value: "fast", label: TIER_ZH.fast!, hint: "快速、低成本" },
  { value: "standard", label: TIER_ZH.standard!, hint: "日常均衡" },
  { value: "strong", label: TIER_ZH.strong!, hint: "复杂研判" },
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
              message: "该模型路由正被后台任务使用，请等待任务结束后再删除。",
            }
          : { code: res.code, message: `删除模型路由失败：${res.message}` },
      );
      return;
    }
    if (editingDeciderId === d.deciderId) resetDeciderForm();
    props.onNotice("已删除模型路由，后续使用 DSH 默认模型。");
    await props.onReload();
  };

  const isEditing = editingDeciderId !== null;

  return (
    <>
      <div data-setting-anchor="model-budget" className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <strong style={{ fontSize: "var(--sf-font-title, 18px)" }}>后台并发上限</strong>
        <div style={{ fontSize: "var(--sf-font-body, 15px)", lineHeight: "var(--sf-leading-body, 22px)", color: "var(--sf-ink-2)" }}>
          设置后台同时运行的任务数上限，满额后自动排队。
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <SfInput
            style={{ width: 195 }}
            value={budgetScope}
            onChange={(e) => setBudgetScope(e.target.value)}
            placeholder="作用范围，留空为全局"
          />
          <SfInput
            type="number"
            min={0}
            style={{ width: 120 }}
            aria-label="后台并发上限" value={budgetLimit}
            onChange={(e) => setBudgetLimit(e.target.value)}
          />
          <SfButton data-sf-cap="settings.model.budget"
            variant="primary"
            loading={busyKey === "budget"}
            disabled={busyKey === "budget"}
            onClick={() => void saveBudget()}
          >
            保存上限
          </SfButton>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {props.budgets.map((b) => (
            <Badge key={b.scope} tone="accent">
              {labelScopeShort(b.scope)}：{b.limitUnits}
            </Badge>
          ))}
        </div>
      </div>

      <div data-setting-anchor="model-routing" className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div>
          <div className="sf-routing-title">
            <strong>{isEditing ? "编辑模型路由" : "按任务选择模型"}</strong>
            <span role="status">{props.loadingModels && !props.llmCatalog ? <SfLoading variant="compact" label="模型目录加载中…" /> : ""}</span>
          </div>
          <p>为知识库分析、语料筛选与复盘任务指定模型。</p>
        </div>
        <div className="sf-routing-form" data-editing={isEditing}>
          <SfSelect
            ariaLabel="任务类型"
            value={decKind}
            options={DECIDER_KIND_OPTIONS}
            onChange={setDecKind}
            style={{ minWidth: "min(160px, 100%)" }}
          />
          <SfSelect
            ariaLabel="模型档位"
            value={decTier}
            options={TIER_OPTIONS}
            onChange={setDecTier}
            style={{ minWidth: "min(185px, 100%)" }}
          />
          <ModelPicker
            ariaLabel="选择后台任务模型"
            value={decRef}
            catalog={props.llmCatalog}
            loading={props.loadingModels}
            onChange={setDecRef}
            style={{ flex: 1, minWidth: "min(230px, 100%)" }}
          />
          <SfButton
            variant="primary"
            loading={busyKey === "decider"}
            disabled={busyKey === "decider"}
            onClick={() => void saveDecider()}
          >
            {busyKey === "decider" ? "保存中…" : isEditing ? "保存更新" : "添加路由"}
          </SfButton>
        </div>

        {props.deciders.length === 0 ? (
          <div style={{ fontSize: "var(--sf-font-body, 15px)", lineHeight: "var(--sf-leading-body, 22px)", color: "var(--sf-ink-2)" }}>
            尚未指定模型，默认使用 DSH 模型。
          </div>
        ) : (
          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 260 }}>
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
                    gap: 12,
                    padding: "8px 12px",
                    borderRadius: 8,
                    background: rowEditing ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                    border: `1px solid ${rowEditing ? "var(--sf-accent)" : "var(--sf-border)"}`,
                    fontSize: "var(--sf-font-body, 15px)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                    <strong>{AI_TASK_KIND_ZH[d.kind] ?? d.kind}</strong>
                    <span style={{ color: "var(--sf-ink-2)" }}>· {TIER_ZH[d.tierTag] ?? d.tierTag} →</span>
                    {disp.providerBadge && <Badge tone="accent">{disp.providerBadge}</Badge>}
                    <span style={{ fontWeight: 500 }}>{disp.label}</span>
                    {disp.subLabel && (
                      <span className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                        ({disp.subLabel})
                      </span>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                    <SfButton
                      size="sm"
                      disabled={deleting || busyKey === "decider"}
                      title={rowEditing ? "取消编辑" : "编辑路由"}
                      onClick={() => rowEditing ? resetDeciderForm() : startEditDecider(d)}
                    >
                      {rowEditing ? "取消" : "编辑"}
                    </SfButton>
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
                      buttonStyle={{ fontSize: "var(--sf-font-body, 15px)" }}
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
