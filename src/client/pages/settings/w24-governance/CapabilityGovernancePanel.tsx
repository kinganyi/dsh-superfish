/**
 * W24-M2 governance — Capability governance panel.
 * Reads the real W2-B endpoints mounted in `panel-routes.ts`:
 *   GET  /v3/w24-capabilities/catalog (+ /catalog/:id/parameters)
 *   GET  /v3/w24-capabilities/budget-reservations
 *   POST /v3/w24-capabilities/budget-reservations/probe
 * and shows the partner-onboarding saga + async forward receipt lookups (real GETs).
 * No sample rows: everything shown is the response of a request made just now.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { fetchSuperfish } from "../../../api.ts";
import { SfLoading } from "../../../components/SfLoading.tsx";
import { SfDialog } from "../../../components/ui/SfDialog.tsx";
import { W24_GOV_CSS } from "./styles.ts";
import { SfButton } from "../../../components/ui/SfButton.tsx";
import { SfInput } from "../../../components/ui/SfInput.tsx";

export interface CapabilityGovernancePanelProps {
  readonly isActive?: boolean;
}

interface ParameterEntryView {
  readonly name: string;
  readonly labelZh: string;
  readonly typeZh: string;
  readonly required: boolean;
  readonly descriptionZh: string;
  readonly choices?: readonly string[];
}

interface ParameterSummaryView {
  readonly total: number;
  readonly requiredCount: number;
  readonly optionalCount: number;
  readonly undocumentedCount: number;
  readonly truncated: boolean;
  readonly entries: readonly ParameterEntryView[];
  readonly text: string;
}

interface CapabilityItemView {
  readonly capabilityId: string;
  readonly toolName: string;
  readonly nameZh: string;
  readonly purposeZh: string;
  readonly riskLevel: string;
  readonly riskReasonZh: string;
  readonly parameterSummary: ParameterSummaryView;
}

interface CapabilityCatalogView {
  readonly generatedAt: string;
  readonly discoveredCount: number;
  readonly filteredCount: number;
  readonly filteredReasons: readonly string[];
  readonly items: readonly CapabilityItemView[];
}

interface BudgetPoolView {
  readonly poolId: string;
  readonly capacity: number;
  readonly committed: number;
  readonly activeUnits: number;
  readonly activeCount: number;
  readonly available: number;
  readonly expiredCount: number;
}

interface BudgetLedgerView {
  readonly now: number;
  readonly pools: readonly BudgetPoolView[];
  readonly activeTotal: number;
}

interface ForwardReceiptView {
  readonly status: string;
  readonly requestId: string;
  readonly targetSessionUid: string;
  readonly targetBotId?: string;
  readonly queuedCount?: number;
  readonly error?: string;
  readonly attemptedAt: string;
  readonly deduplicated?: boolean;
  readonly message?: string;
}

interface SagaViewLite {
  readonly sagaId?: string;
  readonly idempotencyKey?: string;
  readonly status?: string;
  readonly currentStep?: string | null;
  readonly failedStep?: string | null;
  readonly errorCode?: string | null;
  readonly botId?: string | null;
  readonly sessionUid?: string | null;
  readonly membershipId?: string | null;
}

function receiptStatusText(status: string): string {
  if (status === "queued") return "已进入投递队列";
  if (status === "delivered") return "已交由宿主投递";
  if (status === "failed") return "投递未完成";
  return status;
}

export function CapabilityGovernancePanel(props: CapabilityGovernancePanelProps): ReactNode {
  const isActive = props.isActive !== false;
  const [catalog, setCatalog] = useState<CapabilityCatalogView | null>(null);
  const [budget, setBudget] = useState<BudgetLedgerView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<CapabilityItemView | null>(null);
  const [probePool, setProbePool] = useState("");
  const [probeNote, setProbeNote] = useState<string | null>(null);
  const [sagaKey, setSagaKey] = useState("");
  const [sagaResult, setSagaResult] = useState<SagaViewLite | null>(null);
  const [sagaError, setSagaError] = useState<string | null>(null);
  const [sagaLoading, setSagaLoading] = useState(false);
  const [receiptId, setReceiptId] = useState("");
  const [receipt, setReceipt] = useState<ForwardReceiptView | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  // W3 复位：写操作防重入（同步 ref 锁 + state 禁用）与只读查询的乱序守卫（只让最新一次请求落库）。
  const [probing, setProbing] = useState(false);
  const probingRef = useRef(false);
  const [probeReservationId, setProbeReservationId] = useState<string | null>(null);
  const [releasing, setReleasing] = useState(false);
  const releasingRef = useRef(false);
  const [receiptLoading, setReceiptLoading] = useState(false);
  const receiptSeqRef = useRef(0);
  const receiptPendingRef = useRef(false);
  const loadSeqRef = useRef(0);
  const sagaSeqRef = useRef(0);
  const sagaPendingRef = useRef(false);

  const load = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    const [catalogRes, budgetRes] = await Promise.all([
      fetchSuperfish<CapabilityCatalogView>("/v3/w24-capabilities/catalog?limit=200"),
      fetchSuperfish<BudgetLedgerView>("/v3/w24-capabilities/budget-reservations"),
    ]);
    if (seq !== loadSeqRef.current) return; // 旧的慢响应晚到：丢弃，不覆盖最新一次请求
    if (catalogRes.ok) setCatalog(catalogRes.data);
    if (budgetRes.ok) setBudget(budgetRes.data);
    const problems: string[] = [];
    if (!catalogRes.ok) problems.push(`能力目录读取失败：${catalogRes.message}`);
    if (!budgetRes.ok) problems.push(`预算预留读取失败：${budgetRes.message}`);
    if (problems.length > 0) setError(problems.join("；"));
    setLoading(false);
  }, []);

  useEffect(() => {
    if (isActive) void load();
  }, [isActive, load]);

  const probe = useCallback(async (): Promise<void> => {
    if (probingRef.current) return; // 同步锁：同一 tick 的连点也只允许一次真实预留
    const poolId = probePool.trim();
    if (!poolId) {
      setProbeNote("请先填写预算池标识。");
      return;
    }
    probingRef.current = true;
    setProbing(true);
    setProbeNote(null);
    try {
      const res = await fetchSuperfish<{ claim: { ok: boolean; message?: string; reservationId?: string } }>(
        "/v3/w24-capabilities/budget-reservations/probe",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ poolId, capacity: 1, units: 1 }) },
      );
      if (!res.ok) {
        setProbeNote(`预算预留探测失败：${res.message}`);
        return;
      }
      if (res.data.claim.ok && res.data.claim.reservationId) {
        setProbeReservationId(res.data.claim.reservationId);
        setProbeNote(`已预留一个席位：${res.data.claim.reservationId}`);
      } else {
        setProbeReservationId(null);
        setProbeNote(res.data.claim.message ?? "未能预留");
      }
      await load();
    } finally {
      probingRef.current = false;
      setProbing(false);
    }
  }, [probePool, load]);

  const releaseReservation = useCallback(async (): Promise<void> => {
    if (!probeReservationId || releasingRef.current) return;
    releasingRef.current = true;
    setReleasing(true);
    try {
      const res = await fetchSuperfish<{ settlement: string; applied: boolean }>(
        "/v3/w24-capabilities/budget-reservations/settle",
        { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ reservationId: probeReservationId, outcome: "release" }) },
      );
      if (!res.ok) {
        setProbeNote(`释放预留失败：${res.message}`);
        return;
      }
      setProbeNote(`已释放预留：${probeReservationId}`);
      setProbeReservationId(null);
      await load();
    } finally {
      releasingRef.current = false;
      setReleasing(false);
    }
  }, [probeReservationId, load]);

  const lookupSaga = useCallback(async (): Promise<void> => {
    if (sagaPendingRef.current) return;
    const key = sagaKey.trim();
    if (!key) {
      setSagaError("请先填写建档幂等键。");
      setSagaResult(null);
      return;
    }
    sagaPendingRef.current = true;
    const seq = ++sagaSeqRef.current;
    setSagaLoading(true);
    setSagaError(null);
    setSagaResult(null);
    try {
      const res = await fetch(`/superfish/api/v3/provisioning/partner-saga?key=${encodeURIComponent(key)}`, {
        headers: { accept: "application/json" },
      });
      let parsed: unknown = null;
      try { parsed = JSON.parse(await res.text()); } catch { parsed = null; }
      if (seq !== sagaSeqRef.current) return;
      if (!res.ok) {
        const message = parsed && typeof parsed === "object" && typeof (parsed as { message?: unknown }).message === "string"
          ? String((parsed as { message?: unknown }).message)
          : `查询没有成功（HTTP ${res.status}）`;
        setSagaError(message);
      } else if (parsed && typeof parsed === "object") {
        setSagaResult(parsed as SagaViewLite);
      } else {
        setSagaError("返回内容无法辨读。");
      }
    } catch {
      if (seq === sagaSeqRef.current) setSagaError("无法连接本地服务，请确认 DSH 正在运行。");
    } finally {
      if (seq === sagaSeqRef.current) setSagaLoading(false);
      sagaPendingRef.current = false;
    }
  }, [sagaKey]);

  const lookupReceipt = useCallback(async (): Promise<void> => {
    if (receiptPendingRef.current) return;
    const id = receiptId.trim();
    if (!id) {
      setReceiptError("请先填写转发请求编号。");
      setReceipt(null);
      return;
    }
    receiptPendingRef.current = true;
    const seq = ++receiptSeqRef.current;
    setReceiptLoading(true);
    setReceiptError(null);
    try {
      const res = await fetchSuperfish<ForwardReceiptView>(`/v3/w24-forward/receipts/${encodeURIComponent(id)}`);
      if (seq !== receiptSeqRef.current) return; // 后发起者胜出，旧的慢响应不覆盖
      if (res.ok) {
        setReceipt(res.data);
      } else {
        setReceipt(null);
        setReceiptError(res.message);
      }
    } finally {
      if (seq === receiptSeqRef.current) setReceiptLoading(false);
      receiptPendingRef.current = false;
    }
  }, [receiptId]);

  return (
    <section className="w24-gov-root" aria-label="能力治理">
      <style>{W24_GOV_CSS}</style>
      <div className="w24-gov-card" data-setting-anchor="gov-cap-desc">
        <div className="w24-gov-row">
          <h3 className="w24-gov-title">能力参数描述</h3>
          <SfButton type="button"  onClick={() => void load()} disabled={loading}>
            {loading ? <SfLoading variant="compact" label="读取中…" /> : "刷新"}
          </SfButton>
        </div>
        {loading && catalog === null ? <p className="w24-gov-sub"><SfLoading variant="inline" label="正在读取能力治理数据…" /></p> : null}
        {error ? (
          <div className="w24-gov-alert" role="alert">
            <span>{error}</span>
            <SfButton type="button"  disabled={loading} onClick={() => void load()}>重试</SfButton>
          </div>
        ) : null}
        {catalog ? (
          <>
            <p className="w24-gov-sub">
              发现 {catalog.discoveredCount} 项能力，已列出 {catalog.items.length} 项，已过滤 {catalog.filteredCount} 项；生成时间 {catalog.generatedAt}
            </p>
            {catalog.items.length === 0 ? <p className="w24-gov-sub">没有可展示的能力。</p> : null}
            <ul className="w24-gov-list">
              {catalog.items.map((item) => (
                <li key={item.capabilityId}>
                  <strong>{item.nameZh}</strong>（{item.toolName}）
                  <span> · 风险等级 {item.riskLevel} · {item.riskReasonZh}</span>
                  <p className="w24-gov-sub">{item.purposeZh}</p>
                  <p className="w24-gov-sub">{item.parameterSummary.text}</p>
                  <SfButton type="button"  onClick={() => setSelected(item)}>
                    查看参数说明（{item.parameterSummary.total} 项）
                  </SfButton>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>

      <div className="w24-gov-card" data-setting-anchor="gov-budget-reserve">
        <h3 className="w24-gov-title">预算预留情况</h3>
        {budget === null ? <p className="w24-gov-sub">还没有读取预算预留快照。</p> : (
          <>
            <p className="w24-gov-sub">活跃预留合计 {budget.activeTotal} 个。</p>
            {budget.pools.length === 0 ? <p className="w24-gov-sub">暂无预算预留记录。</p> : null}
            <ul className="w24-gov-list">
              {budget.pools.map((pool) => (
                <li key={pool.poolId}>
                  预算池 {pool.poolId} · 容量 {pool.capacity} · 已提交 {pool.committed} · 预留中 {pool.activeUnits}（{pool.activeCount} 张） · 可用 {pool.available} · 已过期 {pool.expiredCount}
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="w24-gov-row">
          <label htmlFor="w24-gov-probe-pool">预算池标识</label>
          <SfInput id="w24-gov-probe-pool"  value={probePool}
            onChange={(event) => setProbePool(event.target.value)} placeholder="输入预算池标识" />
          <SfButton type="button"  disabled={probing} onClick={() => void probe()}>
            {probing ? <SfLoading variant="compact" label="处理中…" /> : "预留探测"}
          </SfButton>
          {probeReservationId ? (
            <SfButton type="button"  disabled={releasing} onClick={() => void releaseReservation()}>
              {releasing ? <SfLoading variant="compact" label="释放中…" /> : "释放预留"}
            </SfButton>
          ) : null}
        </div>
        {probeNote ? <p className="w24-gov-sub">{probeNote}</p> : null}
      </div>

      <div data-setting-anchor="gov-provision-receipt" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="w24-gov-card">
        <h3 className="w24-gov-title">伙伴建档进度查询</h3>
        <div className="w24-gov-row">
          <label htmlFor="w24-gov-saga-key">建档幂等键</label>
          <SfInput id="w24-gov-saga-key"  value={sagaKey}
            onChange={(event) => setSagaKey(event.target.value)} placeholder="输入建档幂等键" />
          <SfButton type="button"  disabled={sagaLoading} onClick={() => void lookupSaga()}>
            {sagaLoading ? <SfLoading variant="compact" label="查询中…" /> : "查询建档进度"}
          </SfButton>
        </div>
        {sagaError ? <div className="w24-gov-alert" role="alert">{sagaError}</div> : null}
        {sagaResult ? (
          <div className="w24-gov-card">
            <p>状态：{sagaResult.status ?? "未知"}</p>
            <p>当前步骤：{sagaResult.currentStep ?? "无"} · 失败步骤：{sagaResult.failedStep ?? "无"}</p>
            <p>伙伴编号：{sagaResult.botId ?? "未生成"} · 会话：{sagaResult.sessionUid ?? "未生成"} · 岗位：{sagaResult.membershipId ?? "未生成"}</p>
            {sagaResult.errorCode ? <p>错误：{sagaResult.errorCode}</p> : null}
          </div>
        ) : null}
      </div>

      <div className="w24-gov-card">
        <h3 className="w24-gov-title">异步转发回执查询</h3>
        <div className="w24-gov-row">
          <label htmlFor="w24-gov-receipt-id">转发请求编号</label>
          <SfInput id="w24-gov-receipt-id"  value={receiptId}
            onChange={(event) => setReceiptId(event.target.value)} placeholder="输入转发请求编号" />
          <SfButton type="button"  disabled={receiptLoading} onClick={() => void lookupReceipt()}>
            {receiptLoading ? <SfLoading variant="compact" label="查询中…" /> : "查询转发回执"}
          </SfButton>
        </div>
        {receiptError ? <div className="w24-gov-alert" role="alert">{receiptError}</div> : null}
        {receipt ? (
          <div className="w24-gov-card">
            <p>回执状态：{receiptStatusText(receipt.status)}{receipt.message ? ` · ${receipt.message}` : ""}</p>
            <p>请求编号：{receipt.requestId} · 目标会话：{receipt.targetSessionUid || "未提供"}</p>
            <p>尝试时间：{receipt.attemptedAt}{receipt.deduplicated ? " · 已去重" : ""}</p>
            {receipt.error ? <p>错误：{receipt.error}</p> : null}
          </div>
        ) : null}
      </div>
      </div>

      <SfDialog layoutKind="review"
        open={selected !== null}
        title={selected ? `${selected.nameZh} · 参数说明` : "参数说明"}
        size="md"
        onClose={() => setSelected(null)}
      >
        {selected ? (
          <div className="w24-gov-root">
            <p className="w24-gov-sub">{selected.purposeZh}</p>
            <p className="w24-gov-sub">{selected.parameterSummary.text}</p>
            <ul className="w24-gov-list">
              {selected.parameterSummary.entries.map((entry) => (
                <li key={entry.name}>
                  <strong>{entry.labelZh}</strong>（{entry.name}） · {entry.typeZh}
                  {entry.required ? " · 必填" : " · 选填"} · {entry.descriptionZh}
                  {entry.choices && entry.choices.length > 0 ? ` · 可选：${entry.choices.join("、")}` : ""}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </SfDialog>
    </section>
  );
}
