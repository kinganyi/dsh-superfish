/**
 * W24-M2 governance — Unified truth projection + sf:// path registry + cold migration preview.
 * Real W2-C GET routes: /n1/w24/truth/search · /n1/w24/paths/roots · /n1/w24/paths/plan (dry-run).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { fetchSuperfish } from "../../../api.ts";
import { SfLoading } from "../../../components/SfLoading.tsx";
import { SfDialog } from "../../../components/ui/SfDialog.tsx";
import { W24_GOV_CSS } from "./styles.ts";
import { SfButton } from "../../../components/ui/SfButton.tsx";
import { SfInput } from "../../../components/ui/SfInput.tsx";

export interface TruthPathMigrationPanelProps {
  readonly isActive?: boolean;
}

interface TruthHitView {
  readonly id: string;
  readonly objectKind: string;
  readonly canonicalKey: string;
  readonly lifecycleState: string;
  readonly title: string;
  readonly snippet: string;
  readonly version: number;
  readonly updatedAt: string;
}

interface TruthSearchView {
  readonly query: string;
  readonly count: number;
  readonly hits: readonly TruthHitView[];
}

interface TruthDetailView extends TruthHitView {
  readonly bodyText: string;
  readonly versions?: readonly unknown[];
  readonly sourceRefs?: readonly unknown[];
}

interface PathRootView {
  readonly alias: string;
  readonly kind: string;
  readonly absPath: string;
  readonly health: { readonly status: string; readonly drift: boolean; readonly message: string };
}

interface MigrationPlanView {
  readonly dryRun: boolean;
  readonly planId: string;
  readonly sourceRoot: string;
  readonly targetRoot: string;
  readonly files: readonly { readonly rel: string; readonly size: number; readonly sha256: string }[];
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly createdAt: string;
}

function healthText(status: string): string {
  if (status === "ok") return "可用";
  if (status === "missing") return "目录不存在";
  if (status === "unreadable") return "无法访问";
  return status;
}

export function TruthPathMigrationPanel(props: TruthPathMigrationPanelProps): ReactNode {
  const isActive = props.isActive !== false;
  const [roots, setRoots] = useState<readonly PathRootView[] | null>(null);
  const [rootsLoading, setRootsLoading] = useState(true);
  const [rootsError, setRootsError] = useState<string | null>(null);

  const [truthQuery, setTruthQuery] = useState("");
  const [truthResult, setTruthResult] = useState<TruthSearchView | null>(null);
  const [truthError, setTruthError] = useState<string | null>(null);
  const [truthLoading, setTruthLoading] = useState(false);
  const [detail, setDetail] = useState<TruthDetailView | null>(null);
  // W3 复位：所有异步查询只让最新一次请求落库（后发起者胜出），并给详情查询一个可见 pending。
  const [detailPendingId, setDetailPendingId] = useState<string | null>(null);
  const rootsSeqRef = useRef(0);
  const truthSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const planSeqRef = useRef(0);

  const [sourceRoot, setSourceRoot] = useState("");
  const [targetRoot, setTargetRoot] = useState("");
  const [plan, setPlan] = useState<MigrationPlanView | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);

  const loadRoots = useCallback(async (): Promise<void> => {
    const seq = ++rootsSeqRef.current;
    setRootsLoading(true);
    setRootsError(null);
    const res = await fetchSuperfish<{ roots: readonly PathRootView[] }>("/n1/w24/paths/roots");
    if (seq !== rootsSeqRef.current) return;
    if (res.ok) setRoots(res.data.roots);
    else setRootsError(`路径根注册表读取失败：${res.message}`);
    setRootsLoading(false);
  }, []);

  useEffect(() => {
    if (isActive) void loadRoots();
  }, [isActive, loadRoots]);

  const searchTruth = useCallback(async (): Promise<void> => {
    const q = truthQuery.trim();
    if (!q) {
      setTruthError("请输入检索关键词。");
      return;
    }
    const seq = ++truthSeqRef.current;
    setTruthLoading(true);
    setTruthError(null);
    const res = await fetchSuperfish<TruthSearchView>(`/n1/w24/truth/search?q=${encodeURIComponent(q)}&limit=50`);
    if (seq !== truthSeqRef.current) return;
    if (res.ok) setTruthResult(res.data);
    else setTruthError(`统一真相检索失败：${res.message}`);
    setTruthLoading(false);
  }, [truthQuery]);

  const openDetail = useCallback(async (hit: TruthHitView): Promise<void> => {
    const seq = ++detailSeqRef.current;
    setDetailPendingId(hit.id);
    setTruthError(null);
    try {
      const res = await fetchSuperfish<TruthDetailView>(`/n1/w24/truth/detail?id=${encodeURIComponent(hit.id)}`);
      if (seq !== detailSeqRef.current) return; // 慢的旧详情晚到：不覆盖后点击的新详情
      if (res.ok) setDetail(res.data);
      else setTruthError(`统一真相详情读取失败：${res.message}`);
    } finally {
      if (seq === detailSeqRef.current) setDetailPendingId(null);
    }
  }, []);

  const runPlan = useCallback(async (): Promise<void> => {
    if (!sourceRoot.trim() || !targetRoot.trim()) {
      setPlanError("请填写源目录与目标目录。");
      return;
    }
    const seq = ++planSeqRef.current;
    setPlanning(true);
    setPlanError(null);
    setPlan(null);
    const res = await fetchSuperfish<MigrationPlanView>("/n1/w24/paths/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceRoot: sourceRoot.trim(), targetRoot: targetRoot.trim() }),
    });
    if (seq !== planSeqRef.current) return;
    if (res.ok) setPlan(res.data);
    else setPlanError(`冷迁移预演失败：${res.message}`);
    setPlanning(false);
  }, [sourceRoot, targetRoot]);

  return (
    <section className="w24-gov-root" aria-label="统一真相与路径治理">
      <style>{W24_GOV_CSS}</style>

      <div className="w24-gov-card" data-setting-anchor="gov-truth-search">
        <h3 className="w24-gov-title">统一真相投影统计</h3>
        <p className="w24-gov-sub">按关键词检索统一真相投影，显示真实命中的条数与摘要。</p>
        <div className="w24-gov-row">
          <label htmlFor="w24-gov-truth-q">检索关键词</label>
          <SfInput id="w24-gov-truth-q"  value={truthQuery}
            onChange={(event) => setTruthQuery(event.target.value)} placeholder="输入关键词" />
          <SfButton type="button"  disabled={truthLoading} onClick={() => void searchTruth()}>
            {truthLoading ? <SfLoading variant="compact" label="检索中…" /> : "检索统一真相"}
          </SfButton>
        </div>
        {truthError ? <div className="w24-gov-alert" role="alert">{truthError}</div> : null}
        {truthResult ? (
          <>
            <p className="w24-gov-sub">关键词「{truthResult.query}」命中 {truthResult.count} 条。</p>
            {truthResult.hits.length === 0 ? <p className="w24-gov-sub">没有命中记录。</p> : null}
            <ul className="w24-gov-list">
              {truthResult.hits.map((hit) => (
                <li key={hit.id}>
                  <strong>{hit.title}</strong> · {hit.objectKind} · {hit.lifecycleState} · v{hit.version}
                  <p className="w24-gov-sub">{hit.snippet}</p>
                  <SfButton type="button"  disabled={detailPendingId === hit.id}
                    aria-busy={detailPendingId === hit.id} onClick={() => void openDetail(hit)}>
                    {detailPendingId === hit.id ? <SfLoading variant="compact" label="读取中…" /> : "查看详情"}
                  </SfButton>
                </li>
              ))}
            </ul>
          </>
        ) : <p className="w24-gov-sub">尚未检索。</p>}
      </div>

      <div className="w24-gov-card" data-setting-anchor="gov-path-roots">
        <div className="w24-gov-row">
          <h3 className="w24-gov-title">sf:// 路径根注册表</h3>
          <SfButton type="button"  onClick={() => void loadRoots()} disabled={rootsLoading}>
            {rootsLoading ? <SfLoading variant="compact" label="读取中…" /> : "刷新"}
          </SfButton>
        </div>
        {rootsError ? (
          <div className="w24-gov-alert" role="alert">
            <span>{rootsError}</span>
            <SfButton type="button"  disabled={rootsLoading} onClick={() => void loadRoots()}>重试</SfButton>
          </div>
        ) : null}
        {roots === null ? <p className="w24-gov-sub">{rootsLoading ? <SfLoading variant="inline" label="正在读取路径根注册表…" /> : "尚未读取。"}</p> : (
          <>
            <p className="w24-gov-sub">共 {roots.length} 个路径根。</p>
            {roots.length === 0 ? <p className="w24-gov-sub">还没有登记路径根。</p> : null}
            <ul className="w24-gov-list">
              {roots.map((root) => (
                <li key={root.alias}>
                  <strong>{root.alias}</strong> · 类型 {root.kind} · {root.absPath} · 状态 {healthText(root.health.status)} · {root.health.message}
                  {root.health.drift ? " · 路径漂移" : ""}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>

      <div className="w24-gov-card" data-setting-anchor="gov-cold-migration">
        <h3 className="w24-gov-title">冷迁移预演</h3>
        <p className="w24-gov-sub">只做计划预演，不会移动任何文件。</p>
        <div className="w24-gov-row">
          <label htmlFor="w24-gov-plan-source">源目录</label>
          <SfInput id="w24-gov-plan-source"  value={sourceRoot}
            onChange={(event) => setSourceRoot(event.target.value)} placeholder="输入源目录绝对路径" />
        </div>
        <div className="w24-gov-row">
          <label htmlFor="w24-gov-plan-target">目标目录</label>
          <SfInput id="w24-gov-plan-target"  value={targetRoot}
            onChange={(event) => setTargetRoot(event.target.value)} placeholder="输入目标目录绝对路径" />
          <SfButton type="button"  disabled={planning} onClick={() => void runPlan()}>
            {planning ? <SfLoading variant="compact" label="预演中…" /> : "生成迁移预演"}
          </SfButton>
        </div>
        {planError ? <div className="w24-gov-alert" role="alert">{planError}</div> : null}
        {plan ? (
          <>
            <p className="w24-gov-sub">
              预演编号 {plan.planId} · 共 {plan.totalFiles} 个文件 · {plan.totalBytes} 字节 · 预演时间 {plan.createdAt}
            </p>
            <p className="w24-gov-sub">源目录 {plan.sourceRoot} → 目标目录 {plan.targetRoot}</p>
            <pre className="w24-gov-pre">{JSON.stringify(plan, null, 2)}</pre>
          </>
        ) : null}
      </div>

      <SfDialog layoutKind="review" open={detail !== null} title={detail ? `真相详情 · ${detail.title}` : "真相详情"} size="lg"
        onClose={() => setDetail(null)}>
        {detail ? (
          <div className="w24-gov-root">
            <p className="w24-gov-sub">编号 {detail.id} · 规范键 {detail.canonicalKey} · 状态 {detail.lifecycleState} · 版本 v{detail.version}</p>
            <pre className="w24-gov-pre">{detail.bodyText}</pre>
          </div>
        ) : null}
      </SfDialog>
    </section>
  );
}
