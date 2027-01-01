import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { SfLoading } from "../components/SfLoading.tsx";
import { localTime } from "./client.ts";
import { CapabilityGrantRequestsSection } from "./CapabilityGrantRequests.tsx";
import { CompanionRuntimeConfigSection } from "./CompanionRuntimeConfigSection.tsx";
import { CompanionToolLoopConfigSection } from "./CompanionToolLoopConfigSection.tsx";
import { ToolCarrierProvisionSection } from "./ToolCarrierProvisionSection.tsx";
import {
  configureToolCapability,
  fetchToolCapabilities,
  fetchToolCapabilityAudit,
  fetchToolCapabilityHistory,
  invokeToolCapabilityReadonly,
  type ToolCapabilitiesLimitsDto,
  type ToolCapabilitiesSnapshotDto,
  type ToolCapabilityAuditDto,
  type ToolCapabilityBudgetDto,
  type ToolCapabilityDto,
  type ToolCapabilityEffectKindDto,
  type ToolCapabilityExecutedViaDto,
  type ToolCapabilityOwnerConfigDto,
  type ToolCapabilityRiskClassDto,
  type ToolCapabilityRiskFloorDto,
  type ToolCapabilitySourceDto,
} from "./tool-capabilities-client.ts";
import { toolCapabilitiesStyles } from "./tool-capabilities-styles.ts";

/** Fixed empty-state copy: the registry is empty until trusted host code registers a capability. */
export const CAPABILITY_EMPTY_TEXT =
  "还没有接入任何工具能力。她当前没有可调用的工具；接入安全只读能力后会显示在这里，由你启用配置。";

/** Fixed notice shown whenever registered capability cards exist (no dialog tool loop in this version). */
export const CAPABILITY_DIALOG_NOTICE =
  "当前版本默认关闭对话中的工具调用；只有主人在上方「对话工具循环（实验）」中明确开启后才可能启用。以下配置用于受权 Gateway 的访问策略。";

/** Inline second-confirmation copy for the single owner-confirmed read-only host test. */
export const CAPABILITY_READONLY_CONFIRM_TEXT =
  "仅由你在宿主 Gateway 执行一次只读读取，不会发送给对话模型，不自动调用；计一次预算。";

/** Passive note shown for non-safe capabilities (never a button for write/egress/execute). */
export const CAPABILITY_HIGH_RISK_TEST_NOTE = "高风险能力不支持面板测试。";

/** Fixed safe error copy for a failed owner-confirmed read-only test (never raw server errors). */
export function capabilityReadonlyErrorText(code: string): string {
  switch (code) {
    case "CAPABILITY_INVALID":
      return "只读测试请求无效，请检查 scope。";
    case "CAPABILITY_NOT_FOUND":
      return "没有找到这个工具能力。";
    case "CAPABILITY_DENIED":
      return "只读测试被当前访问策略拒绝，未执行。请检查启用状态、scope 与到期时间。";
    case "CAPABILITY_UNSUPPORTED":
      return "该能力不支持面板只读测试。";
    case "CAPABILITY_BUDGET_EXCEEDED":
      return "该能力的调用预算已用尽，请稍后再试。";
    case "CAPABILITY_AUDIT_FAILED":
      return "能力调用审计写入失败，未执行或未返回结果。";
    default:
      return "只读测试未完成，请稍后重试。";
  }
}

export const CAPABILITY_SOURCE_LABEL: Readonly<Record<ToolCapabilitySourceDto, string>> = {
  native: "原生",
  plugin: "插件",
  superfish: "SuperFish",
  mcp: "MCP",
  carrier: "宿主载体",
};

export const CAPABILITY_RISK_LABEL: Readonly<Record<ToolCapabilityRiskClassDto, string>> = {
  read: "只读",
  write: "写入",
  egress: "外发",
  execute: "执行",
  destructive: "破坏性",
};

export const CAPABILITY_EFFECT_LABEL: Readonly<Record<ToolCapabilityEffectKindDto, string>> = {
  none_read: "无副作用（只读）",
  local_write: "本地写入",
  external_write: "外部写入",
  network: "网络访问",
  local_exec: "本地执行",
};

export const CAPABILITY_FLOOR_LABEL: Readonly<Record<ToolCapabilityRiskFloorDto, string>> = {
  auto_allowed_candidate: "可配置自动放行",
  owner_confirm: "每次需主人确认",
};

const PAGE_SIZE = 10;

/** Comma (ASCII or full-width) separated exact scopes; empty means "no scope allowed". */
export function parseCapabilityScopes(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[,，\n]/u)) {
    const scope = part.trim();
    if (scope.length === 0 || out.includes(scope)) continue;
    out.push(scope);
  }
  return out;
}

/** Auto-allow is offered only when the derived floor AND all manifest dimensions agree. */
export function capabilityAutoEligible(cap: ToolCapabilityDto): boolean {
  return cap.riskFloor === "auto_allowed_candidate"
    && cap.riskClass === "read"
    && cap.idempotent
    && cap.effectKind === "none_read";
}

/**
 * The panel test button is offered only for a production-ready, host-enabled safe read-only
 * capability whose live owner config is enabled, has at least one exact allowed scope and is not
 * expired. High-risk / unconfigured / disabled / expired capabilities never get a test button.
 */
export function capabilityReadonlyTestEligible(cap: ToolCapabilityDto, nowMs: number = Date.now()): boolean {
  if (!capabilityAutoEligible(cap) || !cap.productionReady || !cap.manifestEnabled) return false;
  const cfg = cap.ownerConfig;
  if (!cfg || !cfg.enabled || cfg.allowedScopes.length === 0) return false;
  if (cfg.expiresAt !== null) {
    const expiresMs = Date.parse(cfg.expiresAt);
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) return false;
  }
  return true;
}

/** Only whitelisted, type-checked output fields from the current response are ever displayed. */
export interface SafeReadonlyOutputSummary {
  readonly service: "superfish";
  readonly companion?: string;
  readonly status?: string;
  readonly readOnly: true;
  readonly version?: string;
}

export function pickSafeReadonlyOutput(raw: unknown): SafeReadonlyOutputSummary | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.service !== "superfish" || record.readOnly !== true) return null;
  const clean: { service: "superfish"; readOnly: true; companion?: string; status?: string; version?: string } = {
    service: "superfish",
    readOnly: true,
  };
  for (const key of ["companion", "status", "version"] as const) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > 128) return null;
    clean[key] = value;
  }
  return clean;
}

interface ReadonlyTestDisplay {
  readonly output: SafeReadonlyOutputSummary;
  readonly auditId: string | null;
  readonly durationMs: number | null;
  readonly executedVia: ToolCapabilityExecutedViaDto | null;
}

const READONLY_AUDIT_ID_RE = /^ci_[A-Za-z0-9_-]{1,125}$/;

function scopeSummary(scopes: readonly string[]): string {
  return scopes.length > 0 ? scopes.join(", ") : "无（不放行任何 scope）";
}

function budgetSummary(budget: ToolCapabilityBudgetDto | null): string {
  return budget ? `${budget.maxCallsPerWindow} 次 / ${budget.windowSeconds} 秒` : "未设置";
}

function HistoryList({ capabilityId }: { readonly capabilityId: string }): ReactNode {
  const mounted = useRef(true);
  const [items, setItems] = useState<readonly ToolCapabilityOwnerConfigDto[] | null>(null);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const { error, setError } = useFeedback();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = async (nextOffset: number): Promise<void> => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const result = await fetchToolCapabilityHistory(capabilityId, { limit: PAGE_SIZE, offset: nextOffset });
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "CAPABILITY_HISTORY_LOAD_FAILED", message: result.message });
        return;
      }
      setItems(result.data.items);
      setOffset(result.data.offset);
      setHasMore(result.data.hasMore);
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  return <div className="sf-cap-details-body" aria-busy={loading}>
    <div className="sf-self-actions">
      <button type="button" className="sf-btn sf-btn-sm" disabled={loading} onClick={() => void load(offset)}
        aria-label={`加载配置历史：${capabilityId}`}>{loading ? <SfLoading label="正在读取…" variant="compact" /> : "加载配置历史"}</button>
      <span className="sf-cap-hint">只读 · 最新版本在前</span>
    </div>
    {error && (
      <Feedback
        key={error.code + error.message}
        tone="danger"
        code={error.code}
        message={error.message}
        onDismiss={() => setError(null)}
      />
    )}
    {items !== null && items.length === 0 && <div className="sf-self-empty">暂无配置历史。保存后会生成第一版只读记录。</div>}
    {items !== null && items.length > 0 && <ul className="sf-cap-history-list" aria-label={`配置历史：${capabilityId}`}>
      {items.map((item) => <li key={`${item.capabilityId}-${item.configVersion}`}>
        <div className="sf-cap-history-head">
          <strong>版本 v{item.configVersion}</strong>
          <span className="sf-self-pill" data-status={item.enabled ? "active" : undefined}>{item.enabled ? "启用" : "停用"}</span>
          <span>自动放行：{item.allowAuto ? "允许" : "不允许"}</span>
          <time dateTime={item.configuredAt}>{localTime(item.configuredAt)}</time>
        </div>
        <div>允许的 scope：{scopeSummary(item.allowedScopes)}</div>
        <div>预算：{budgetSummary(item.budget)} · 到期：{item.expiresAt ? localTime(item.expiresAt) : "长期有效"}</div>
        {item.note !== null && <div className="sf-cap-history-note">备注：{item.note}</div>}
      </li>)}
    </ul>}
    {items !== null && items.length > 0 && <div className="sf-cap-pager">
      <span>{`第 ${offset + 1}–${offset + items.length} 条`}</span>
      <div>
        <button type="button" className="sf-btn sf-btn-sm" disabled={loading || offset === 0}
          aria-label={`上一页配置历史：${capabilityId}`} onClick={() => void load(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
        <button type="button" className="sf-btn sf-btn-sm" disabled={loading || !hasMore}
          aria-label={`下一页配置历史：${capabilityId}`} onClick={() => void load(offset + PAGE_SIZE)}>下一页</button>
      </div>
    </div>}
  </div>;
}

function AuditList(): ReactNode {
  const mounted = useRef(true);
  const [items, setItems] = useState<readonly ToolCapabilityAuditDto[] | null>(null);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const { error, setError } = useFeedback();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = async (nextOffset: number): Promise<void> => {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const result = await fetchToolCapabilityAudit({ limit: PAGE_SIZE, offset: nextOffset });
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "CAPABILITY_AUDIT_LOAD_FAILED", message: result.message });
        return;
      }
      setItems(result.data.items);
      setOffset(result.data.offset);
      setHasMore(result.data.hasMore);
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  return <div className="sf-cap-details-body" aria-busy={loading}>
    <div className="sf-self-actions">
      <button type="button" className="sf-btn sf-btn-sm" disabled={loading} onClick={() => void load(offset)}>
        {loading ? <SfLoading label="正在读取…" variant="compact" /> : "加载审计记录"}</button>
      <span className="sf-cap-hint">只读 · 最新的在前 · 不能修改或删除</span>
    </div>
    {error && (
      <Feedback
        key={error.code + error.message}
        tone="danger"
        code={error.code}
        message={error.message}
        onDismiss={() => setError(null)}
      />
    )}
    {items !== null && items.length === 0 && <div className="sf-self-empty">暂无审计记录。</div>}
    {items !== null && items.length > 0 && <ul className="sf-cap-history-list" aria-label="审计记录列表">
      {items.map((item) => <li key={item.id}>
        <div className="sf-cap-history-head">
          <strong>{item.action === "register" ? "注册" : "配置"}</strong>
          <span>{item.actor.kind === "owner" ? "主人" : "宿主"}</span>
          <time dateTime={item.created_at}>{localTime(item.created_at)}</time>
        </div>
        <div>目标：{item.targetId} · 版本 v{item.configVersion}</div>
        {item.reason !== null && <div className="sf-cap-history-note">备注：{item.reason}</div>}
      </li>)}
    </ul>}
    {items !== null && items.length > 0 && <div className="sf-cap-pager">
      <span>{`第 ${offset + 1}–${offset + items.length} 条`}</span>
      <div>
        <button type="button" className="sf-btn sf-btn-sm" disabled={loading || offset === 0}
          onClick={() => void load(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
        <button type="button" className="sf-btn sf-btn-sm" disabled={loading || !hasMore}
          onClick={() => void load(offset + PAGE_SIZE)}>下一页</button>
      </div>
    </div>}
  </div>;
}

interface CardProps {
  readonly cap: ToolCapabilityDto;
  readonly limits: ToolCapabilitiesLimitsDto;
  readonly onSaved: (notice: string) => Promise<void>;
  readonly onReload: () => Promise<void>;
  readonly onNotice: (notice: string) => void;
}

function CapabilityCard({ cap, limits, onSaved, onReload, onNotice }: CardProps): ReactNode {
  const cfg = cap.ownerConfig;
  const autoEligible = capabilityAutoEligible(cap);
  const [enabled, setEnabled] = useState(cfg?.enabled ?? false);
  const [allowAuto, setAllowAuto] = useState(autoEligible ? (cfg?.allowAuto ?? false) : false);
  const [scopesText, setScopesText] = useState((cfg?.allowedScopes ?? []).join(", "));
  const [maxCalls, setMaxCalls] = useState(cfg?.budget ? String(cfg.budget.maxCallsPerWindow) : "");
  const [windowSeconds, setWindowSeconds] = useState(cfg?.budget ? String(cfg.budget.windowSeconds) : "");
  const [expiresLocal, setExpiresLocal] = useState(localTime(cfg?.expiresAt ?? null, true));
  const [note, setNote] = useState(cfg?.note ?? "");
  const [saving, setSaving] = useState(false);
  const [invalid, setInvalid] = useState("");
  const { error, setError } = useFeedback();
  const [conflict, setConflict] = useState(false);
  const [readConfirmOpen, setReadConfirmOpen] = useState(false);
  const [readScope, setReadScope] = useState(cfg?.allowedScopes[0] ?? "");
  const [readBusy, setReadBusy] = useState(false);
  const [readInvalid, setReadInvalid] = useState("");
  const [readResult, setReadResult] = useState<ReadonlyTestDisplay | null>(null);
  const readBusyRef = useRef(false);
  const mounted = useRef(true);
  const readEligible = capabilityReadonlyTestEligible(cap);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const submit = async (): Promise<void> => {
    if (saving) return;
    setInvalid("");
    setError(null);
    setConflict(false);

    const scopes = parseCapabilityScopes(scopesText);
    if (scopes.length > limits.maxScopes) {
      setInvalid(`允许的 scope 最多 ${limits.maxScopes} 个。`);
      return;
    }
    let budget: ToolCapabilityBudgetDto | null = null;
    const maxRaw = maxCalls.trim();
    const windowRaw = windowSeconds.trim();
    if (maxRaw.length > 0 || windowRaw.length > 0) {
      if (maxRaw.length === 0 || windowRaw.length === 0) {
        setInvalid("预算需同时填写调用次数上限与窗口秒数，或都留空。");
        return;
      }
      const maxCallsNum = Number(maxRaw);
      const windowNum = Number(windowRaw);
      if (!Number.isSafeInteger(maxCallsNum) || maxCallsNum < 1 || maxCallsNum > limits.maxCallsPerWindow) {
        setInvalid(`调用次数上限需为 1–${limits.maxCallsPerWindow} 的整数。`);
        return;
      }
      if (!Number.isSafeInteger(windowNum) || windowNum < 1 || windowNum > limits.windowSecondsMax) {
        setInvalid(`窗口秒数需为 1–${limits.windowSecondsMax} 的整数。`);
        return;
      }
      budget = { maxCallsPerWindow: maxCallsNum, windowSeconds: windowNum };
    }
    let expiresAt: string | null = null;
    if (expiresLocal.trim().length > 0) {
      const ms = Date.parse(expiresLocal);
      if (!Number.isFinite(ms)) {
        setInvalid("到期时间格式无效，请重新选择。");
        return;
      }
      if (ms <= Date.now()) {
        setInvalid("到期时间必须晚于当前时间；留空表示长期有效。");
        return;
      }
      expiresAt = new Date(ms).toISOString();
    }
    const trimmedNote = note.trim();

    setSaving(true);
    try {
      const result = await configureToolCapability({
        capabilityId: cap.id,
        enabled,
        allowAuto: autoEligible ? allowAuto : false,
        allowedScopes: scopes,
        budget,
        expiresAt,
        note: trimmedNote.length > 0 ? trimmedNote : null,
        expectedConfigVersion: cfg?.configVersion ?? 0,
      });
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "CAPABILITY_CONFIG_SAVE_FAILED", message: result.message });
        if (result.code === "CAPABILITY_CONFLICT") setConflict(true);
        return;
      }
      await onSaved("已保存工具能力配置。");
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  const openReadonlyConfirm = (): void => {
    if (readBusyRef.current) return;
    setReadInvalid("");
    setError(null);
    setReadScope(cfg?.allowedScopes[0] ?? "");
    setReadConfirmOpen(true);
  };

  const submitReadonlyTest = async (): Promise<void> => {
    if (readBusyRef.current || saving) return;
    setReadInvalid("");
    setError(null);
    if (!cfg || !cfg.enabled) {
      setReadInvalid("当前配置未启用，不能执行只读读取。");
      return;
    }
    const scope = readScope.trim();
    if (scope.length === 0 || !cfg.allowedScopes.includes(scope)) {
      setReadInvalid("只读测试的 scope 必须是当前配置允许的精确值，未发送请求。");
      return;
    }
    readBusyRef.current = true;
    setReadBusy(true);
    // A new attempt replaces any previous summary: only the current response may be displayed.
    setReadResult(null);
    try {
      const result = await invokeToolCapabilityReadonly({ capabilityId: cap.id, scope, confirm: true });
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "CAPABILITY_READONLY_FAILED", message: capabilityReadonlyErrorText(result.code) });
        return;
      }
      const data = result.data;
      if (!data || data.outcome !== "executed") {
        setError({ code: "CAPABILITY_READONLY_BAD_RESULT", message: "只读测试返回结果不符合安全约束，已隐藏。" });
        return;
      }
      const output = pickSafeReadonlyOutput(data.output);
      if (!output) {
        setError({ code: "CAPABILITY_READONLY_BAD_RESULT", message: "只读测试返回结果不符合安全约束，已隐藏。" });
        return;
      }
      // Only whitelisted fields from THIS response are copied for display; everything else drops.
      const auditId = typeof data.auditId === "string" && READONLY_AUDIT_ID_RE.test(data.auditId) ? data.auditId : null;
      const durationMs = typeof data.durationMs === "number" && Number.isFinite(data.durationMs)
        && data.durationMs >= 0 && data.durationMs <= 3_600_000 ? Math.round(data.durationMs) : null;
      const executedVia = data.executedVia === "owner_confirmed" || data.executedVia === "auto_allowed"
        ? data.executedVia : null;
      setReadResult({ output, auditId, durationMs, executedVia });
      setReadInvalid("");
      setReadConfirmOpen(false);
      onNotice("已由主人确认执行一次只读读取。");
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      readBusyRef.current = false;
      if (mounted.current) setReadBusy(false);
    }
  };

  return <article className="sf-cap-card" data-capability-id={cap.id} aria-labelledby={`sf-cap-title-${cap.id}`}>
    <div className="sf-cap-title-row">
      <h3 className="sf-cap-title" id={`sf-cap-title-${cap.id}`}>{cap.displayName}</h3>
      <span className="sf-self-pill" data-status={cfg ? (cfg.enabled ? "active" : undefined) : undefined}>
        {cfg ? (cfg.enabled ? "已启用" : "已停用（已撤销）") : "未配置 · 默认停用"}
      </span>
      {!cap.productionReady && <span className="sf-self-pill">尚未生产就绪</span>}
      {!cap.manifestEnabled && <span className="sf-self-pill">清单已停用（宿主）</span>}
      <span className="sf-self-pill" data-status="draft">仅宿主只读通道 · 对话未接入</span>
    </div>
    {cap.description.length > 0 && <p className="sf-cap-desc">{cap.description}</p>}
    <dl className="sf-cap-facts">
      <div><dt>来源</dt><dd>{CAPABILITY_SOURCE_LABEL[cap.source]} · {cap.sourceRef}</dd></div>
      <div><dt>稳定标识</dt><dd>{cap.stableKey}</dd></div>
      <div><dt>风险等级</dt><dd>{CAPABILITY_RISK_LABEL[cap.riskClass]}</dd></div>
      <div><dt>副作用</dt><dd>{CAPABILITY_EFFECT_LABEL[cap.effectKind]}</dd></div>
      <div><dt>幂等</dt><dd>{cap.idempotent ? "是" : "否"}</dd></div>
      <div><dt>风险下限</dt><dd>{CAPABILITY_FLOOR_LABEL[cap.riskFloor]}</dd></div>
      <div><dt>生产就绪</dt><dd>{cap.productionReady ? "是" : "否（宿主尚未标记）"}</dd></div>
      <div><dt>注册时间</dt><dd>{localTime(cap.registeredAt)}</dd></div>
      <div><dt>当前配置版本</dt><dd>{cfg ? `v${cfg.configVersion} · 更新于 ${localTime(cfg.updatedAt)}` : "v0 · 尚未配置"}</dd></div>
    </dl>

    <div className="sf-cap-form" role="group" aria-label={`配置 ${cap.displayName}`}>
      <div className="sf-cap-field sf-cap-field-wide">
        <label className="sf-cap-check">
          <input type="checkbox" checked={enabled} disabled={saving} aria-label={`启用工具能力：${cap.displayName}`}
            onChange={(event) => setEnabled(event.target.checked)} />
          <span><strong>启用这个能力</strong>：关闭即停用并撤销授权；历史版本仍只读保留。</span>
        </label>
      </div>
      <div className="sf-cap-field sf-cap-field-wide">
        {autoEligible
          ? <>
            <label className="sf-cap-check">
              <input type="checkbox" checked={allowAuto} disabled={saving} aria-label={`允许自动放行：${cap.displayName}`}
                onChange={(event) => setAllowAuto(event.target.checked)} />
              <span><strong>允许自动放行</strong>：只读、幂等、无副作用的能力才可配置；仍需精确 scope 匹配且在有效期内。</span>
            </label>
            <span className="sf-cap-hint">这只是权限策略候选；本页不会执行任何工具，当前版本也未接入对话工具循环，实际调用只可能来自宿主内部受权只读通道。</span>
          </>
          : <label className="sf-cap-check">
            <input type="checkbox" checked={false} disabled aria-label={`允许自动放行：${cap.displayName}`} />
            <span><strong>每次需主人确认</strong>：风险下限不允许自动放行，此处不可勾选。</span>
          </label>}
      </div>
      <label className="sf-cap-field sf-cap-field-wide">
        <span className="sf-cap-field-label"><span>允许的 scope（逗号分隔）</span><small>留空 = 不放行</small></span>
        <input type="text" className="sf-cap-input" value={scopesText} disabled={saving}
          aria-label={`允许的 scope（逗号分隔）：${cap.displayName}`} placeholder="例如 notes:read, project:summary"
          onChange={(event) => setScopesText(event.target.value)} />
        <span className="sf-cap-hint">精确匹配，不支持通配符；留空表示不放行任何 scope。最多 {limits.maxScopes} 个，每个最长 {limits.scopeMaxChars} 字符。</span>
      </label>
      <label className="sf-cap-field">
        <span className="sf-cap-field-label"><span>预算：最多调用次数（选填）</span><small>1–{limits.maxCallsPerWindow}</small></span>
        <input type="number" className="sf-cap-input" min={1} max={limits.maxCallsPerWindow} step={1} inputMode="numeric"
          value={maxCalls} disabled={saving} aria-label={`预算最大调用次数：${cap.displayName}`}
          onChange={(event) => setMaxCalls(event.target.value)} />
      </label>
      <label className="sf-cap-field">
        <span className="sf-cap-field-label"><span>预算窗口秒数（选填）</span><small>1–{limits.windowSecondsMax}</small></span>
        <input type="number" className="sf-cap-input" min={1} max={limits.windowSecondsMax} step={1} inputMode="numeric"
          value={windowSeconds} disabled={saving} aria-label={`预算窗口秒数：${cap.displayName}`}
          onChange={(event) => setWindowSeconds(event.target.value)} />
      </label>
      <div className="sf-cap-field sf-cap-field-wide">
        <label className="sf-cap-field-label" htmlFor={`sf-cap-exp-${cap.id}`}>
          <span>到期时间（选填）</span><small>留空 = 长期有效</small>
        </label>
        <div className="sf-cap-expiry-row">
          <input id={`sf-cap-exp-${cap.id}`} type="datetime-local" className="sf-cap-input" value={expiresLocal}
            disabled={saving} aria-label={`到期时间：${cap.displayName}`}
            onChange={(event) => setExpiresLocal(event.target.value)} />
          {expiresLocal.length > 0 && <button type="button" className="sf-btn sf-btn-sm" disabled={saving}
            aria-label={`清除到期时间：${cap.displayName}`} onClick={() => setExpiresLocal("")}>清除</button>}
        </div>
        <span className="sf-cap-hint">到期后该配置不再放行；留空表示长期有效。</span>
      </div>
      <label className="sf-cap-field sf-cap-field-wide">
        <span className="sf-cap-field-label"><span>配置备注（选填）</span><small>最多 {limits.noteMaxChars} 字</small></span>
        <textarea className="sf-self-textarea" rows={2} maxLength={limits.noteMaxChars} value={note} disabled={saving}
          aria-label={`配置备注：${cap.displayName}`} placeholder="写给自己的说明，会进入只读历史与审计"
          onChange={(event) => setNote(event.target.value)} />
      </label>
    </div>

    {invalid && <div className="sf-self-error" role="alert">{invalid}</div>}
    {error && (
      <Feedback
        key={error.code + error.message}
        tone="danger"
        code={error.code}
        message={error.message}
        onDismiss={() => setError(null)}
      />
    )}
    <div className="sf-cap-actions">
      <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={saving} onClick={() => void submit()}
        aria-label={`保存工具能力配置：${cap.displayName}`}>{saving ? "正在保存…" : "保存配置"}</button>
      <span className="sf-self-muted">保存会自动带上当前配置版本 v{cfg?.configVersion ?? 0}，防止覆盖别处的改动。</span>
      {conflict && <button type="button" className="sf-btn sf-btn-sm" disabled={saving}
        aria-label={`刷新最新配置：${cap.displayName}`} onClick={() => void onReload()}>刷新最新配置</button>}
    </div>

    <section className="sf-cap-test" aria-label={`只读测试：${cap.displayName}`} aria-busy={readBusy}>
      {readEligible
        ? (readConfirmOpen
          ? <div className="sf-cap-confirm" role="group" aria-label={`确认只读测试：${cap.displayName}`}>
            <p className="sf-cap-confirm-text">{CAPABILITY_READONLY_CONFIRM_TEXT}</p>
            <p className="sf-cap-hint">这只由你手动触发一次宿主 Gateway 只读读取，不是她发起的工具调用；不会自动重试或轮询。</p>
            <label className="sf-cap-field">
              <span className="sf-cap-field-label">
                <span>本次只读测试 scope（必须与允许列表精确一致）</span>
                <small>允许：{scopeSummary(cfg?.allowedScopes ?? [])}</small>
              </span>
              <input type="text" className="sf-cap-input" value={readScope} disabled={readBusy}
                aria-label={`只读测试 scope：${cap.displayName}`} autoComplete="off" spellCheck={false}
                onChange={(event) => setReadScope(event.target.value)} />
            </label>
            {readInvalid && <div className="sf-self-error" role="alert">{readInvalid}</div>}
            <div className="sf-cap-actions">
              <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={readBusy}
                aria-label={`确认执行一次只读读取：${cap.displayName}`} onClick={() => void submitReadonlyTest()}>
                {readBusy ? "正在执行只读读取…" : "确认执行一次只读读取"}</button>
              <button type="button" className="sf-btn sf-btn-sm" disabled={readBusy}
                aria-label={`取消只读读取：${cap.displayName}`}
                onClick={() => { if (!readBusyRef.current) { setReadConfirmOpen(false); setReadInvalid(""); setError(null); } }}>取消</button>
            </div>
          </div>
          : <div className="sf-cap-test-row">
            <button type="button" className="sf-btn sf-btn-sm" disabled={saving || readBusy}
              aria-label={`测试只读读取：${cap.displayName}`} onClick={openReadonlyConfirm}>测试只读读取</button>
            <span className="sf-cap-hint">仅由你在宿主 Gateway 手动执行一次只读读取；不会发送给对话模型，也不会自动调用。</span>
          </div>)
        : <p className="sf-cap-hint">
          {capabilityAutoEligible(cap) && cap.productionReady && cap.manifestEnabled
            ? "启用并保存有效的 scope（且未过期）后，可由你手动测试一次只读读取。"
            : CAPABILITY_HIGH_RISK_TEST_NOTE}
          {" "}对话中的工具调用仍未开放，这里不提供自动调用。
        </p>}
      {readResult && <div className="sf-cap-test-result" role="region"
        aria-label={`只读读取结果：${cap.displayName}`} data-testid="capability-readonly-result">
        <div className="sf-cap-history-head">
          <strong>只读读取结果</strong>
          <span className="sf-self-pill" data-status="active">已执行一次</span>
          <span>执行通道：{readResult.executedVia === "owner_confirmed"
            ? "主人确认（owner_confirmed）"
            : readResult.executedVia === "auto_allowed" ? "自动放行（auto_allowed）" : "未提供"}</span>
        </div>
        <pre className="sf-cap-output">{JSON.stringify(readResult.output, null, 2)}</pre>
        <div className="sf-cap-hint">
          {readResult.auditId !== null ? `审计编号：${readResult.auditId}` : ""}
          {readResult.auditId !== null && readResult.durationMs !== null ? " · " : ""}
          {readResult.durationMs !== null ? `耗时 ${readResult.durationMs} ms` : ""}
        </div>
        <div className="sf-cap-hint">仅显示本次返回的白名单字段；这只由你在宿主 Gateway 手动触发，不是对话模型调用。</div>
      </div>}
    </section>

    <details className="sf-cap-details">
      <summary>配置历史（只读）</summary>
      <HistoryList capabilityId={cap.id} />
    </details>
  </article>;
}

export function CapabilityCenter({ onClose, embedded }: { readonly onClose: () => void; readonly embedded?: boolean }): ReactNode {
  const mounted = useRef(true);
  const [snap, setSnap] = useState<ToolCapabilitiesSnapshotDto | null>(null);
  const [loading, setLoading] = useState(true);
  const { error, setError, notice, setNotice } = useFeedback();
  // Bumped after a runtime-config save so the sibling tool-loop switch re-reads its snapshot
  // (the full editor can create/enable companion-v2.json, changing that switch's editability).
  const [toolLoopRevision, setToolLoopRevision] = useState(0);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const result = await fetchToolCapabilities();
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "TOOL_CAPABILITIES_LOAD_FAILED", message: result.message });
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

  const onSaved = async (message: string): Promise<void> => {
    setNotice(message);
    setError(null);
    await load();
  };

  const retryLoad = (): void => {
    setError(null);
    void load();
  };

  const body = (<>
    <style>{toolCapabilitiesStyles}</style>
    <div className="sf-self sf-cap" aria-busy={loading} data-testid="capability-center">
      {error && (
        <Feedback
          key={`error-${error.code}:${error.message}`}
          tone="danger"
          code={error.code}
          message={error.message}
          onDismiss={() => setError(null)}
        />
      )}
      {notice && <Feedback key={`notice-${notice.id}`} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
      <CompanionRuntimeConfigSection
        onNotice={(message: string) => { setNotice(message); setError(null); }}
        onSaved={() => { setToolLoopRevision((revision) => revision + 1); }}
      />
      <CompanionToolLoopConfigSection key={`tl-config-${toolLoopRevision}`}
        onNotice={(message: string) => { setNotice(message); setError(null); }} />
      <ToolCarrierProvisionSection
        onNotice={(message: string) => { setNotice(message); setError(null); }}
      />
      <CapabilityGrantRequestsSection
        capabilities={snap?.capabilities ?? []}
        onNotice={(message: string) => { setNotice(message); setError(null); }}
      />
      {!snap && loading && <div className="sf-self-loading"><SfLoading label="正在读取工具能力…" variant="block" /></div>}
      {!snap && !loading && <div className="sf-self-actions">
        <button type="button" className="sf-btn sf-btn-sm" onClick={retryLoad}>重试</button>
        <span className="sf-self-muted">尚未启用工具能力配置，或当前无法读取。</span>
      </div>}
      {snap && snap.capabilities.length === 0 && <section className="sf-self-section" aria-label="工具能力空态">
        <div className="sf-self-section-head">
          <h3>工具能力</h3>
          <span className="sf-self-pill" data-status="draft">尚未接入</span>
        </div>
        <p className="sf-cap-empty-text">{CAPABILITY_EMPTY_TEXT}</p>
        <p className="sf-self-muted">这里不会自动注册工具，也不提供示例或假工具。只有受信任的宿主代码接入清单后，能力才会显示在这里。</p>
      </section>}
      {snap && snap.capabilities.length > 0 && <>
        <div className="sf-cap-notice" role="note" data-testid="capability-dialog-notice">
          {CAPABILITY_DIALOG_NOTICE}
        </div>
        <p className="sf-self-muted">逐项确认是否启用，并填写允许的 scope、预算、到期时间与备注。停用即撤销；每次保存都会生成一个新的只读配置版本。</p>
        <div className="sf-cap-list">
          {snap.capabilities.map((cap) => <CapabilityCard
            key={`${cap.id}:${cap.ownerConfig?.configVersion ?? 0}`}
            cap={cap}
            limits={snap.limits}
            onSaved={onSaved}
            onReload={load}
            onNotice={(message: string) => { setNotice(message); setError(null); }}
          />)}
        </div>
      </>}
      {snap && <section className="sf-self-section">
        <details className="sf-cap-details">
          <summary>审计记录（只读）</summary>
          <AuditList />
        </details>
      </section>}
    </div>
  </>);
  if (embedded) return body;
  return <SfDialog layoutKind="picker" open
    title="工具能力"
    description="逐项决定是否允许未来受权调用 · 仅安全只读能力可由你在宿主 Gateway 手动测试一次"
    width={920}
    onClose={() => onClose()}
    headerActions={<span className="sf-self-pill">仅主人可见</span>}
  >{body}</SfDialog>;
}
