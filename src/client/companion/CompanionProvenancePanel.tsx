import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { localTime } from "./client.ts";
import { provenanceStyles } from "./styles.ts";
import { SfLoading } from "../components/SfLoading.tsx";
import {
  fetchCompanionProvenance,
  isCompanionReadUnavailable,
  type CompanionForgetAuditRecord,
  type CompanionProvenanceViewResult,
} from "./provenance-client.ts";
import {
  PROVENANCE_SOURCE_KINDS,
  provenanceKindLabel,
  summarizeProvenanceImpact,
  type ProvenanceImpactGroup,
} from "./provenance-summary.ts";

/** At most this many node rows are rendered, even when the view holds thousands. */
export const PROVENANCE_NODE_PAGE = 30;

function previewIds(group: ProvenanceImpactGroup): string {
  const ids = group.ids.slice(0, 5).join("、");
  return group.ids.length > 5 ? ids + " 等" : ids;
}

function ForgetAuditLine({ audit }: { readonly audit: CompanionForgetAuditRecord }): ReactNode {
  const warnings = Array.isArray(audit.warnings) ? audit.warnings : [];
  return <li className="sf-prov-audit">
    <span>结果 {audit.outcome}</span> · <time dateTime={audit.at}>{localTime(audit.at)}</time> · 已删除：{audit.deleted ? "是" : "否"}
    {" "}· 部分：{audit.partial ? "是" : "否"}
    {warnings.length > 0 && <span className="sf-prov-warning"> · 警告：{warnings.join("、")}</span>}
  </li>;
}

/**
 * Journal detail's collapsible "来源与影响" panel.
 *
 * The GET is sent only after the owner presses the button (never on mount). The result is a
 * metadata-only provenance view: no text, no prose, no causal claim. The whole panel is keyed
 * by record id at the Journal call site, so switching records drops the previous result.
 */
export function CompanionProvenancePanel({ recordId, autoLoad = false }: {
  readonly recordId: string;
  readonly autoLoad?: boolean;
}): ReactNode {
  const [phase, setPhase] = useState<"idle" | "loading" | "ready" | "empty" | "error">("idle");
  const [data, setData] = useState<CompanionProvenanceViewResult | null>(null);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const seq = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; seq.current += 1; };
  }, []);

  const load = async (): Promise<void> => {
    const token = ++seq.current;
    setPhase("loading");
    setError("");
    try {
      const result = await fetchCompanionProvenance(recordId);
      if (!mounted.current || token !== seq.current) return;
      if (!result.ok) {
        if (isCompanionReadUnavailable(result)) {
          setData(null);
          setPhase("empty");
          return;
        }
        setError("来源线索暂时无法读取，请稍后重试。");
        setPhase("error");
        return;
      }
      setData(result.data);
      setPhase("ready");
    } catch {
      if (mounted.current && token === seq.current) {
        setError("来源线索暂时无法读取，请稍后重试。");
        setPhase("error");
      }
    }
  };

  useEffect(() => {
    if (autoLoad) void load();
  }, [autoLoad, recordId]);

  const nodes = data?.nodes ?? [];
  const visibleNodes = useMemo(() => nodes.slice(0, PROVENANCE_NODE_PAGE), [nodes]);
  const impact = useMemo(() => summarizeProvenanceImpact(nodes), [nodes]);

  if (phase === "idle") {
    return <div className="sf-prov-actions">
      <button type="button" className="sf-btn sf-btn-sm" onClick={() => void load()}>来源与影响</button>
    </div>;
  }
  if (phase === "loading") {
    return <div className="sf-prov"><p className="sf-prov-note"><SfLoading label="正在读取来源线索…" variant="inline" /></p></div>;
  }
  if (phase === "empty") {
    return <div className="sf-prov"><p className="sf-prov-note">没有更多来源线索。</p></div>;
  }
  if (phase === "error" || !data) {
    return <div className="sf-prov">
      <p className="sf-prov-error" role="alert">{error || "来源线索暂时无法读取，请稍后重试。"}</p>
      <div className="sf-prov-actions"><button type="button" className="sf-btn sf-btn-sm" onClick={() => void load()}>重试</button></div>
    </div>;
  }

  const counts = data.counts;
  const byKind = (counts?.byKind ?? {}) as Readonly<Record<string, number>>;
  const totalNodes = Math.max(Number(counts?.nodes ?? 0) || 0, nodes.length);
  const audits = Array.isArray(data.forgetAudits) ? data.forgetAudits : [];
  const forgottenMessages = Array.isArray(data.forgottenMessages) ? data.forgottenMessages : [];
  const staleSummaries = Array.isArray(data.staleSummaries) ? data.staleSummaries : [];
  const selfTaints = Array.isArray(data.selfTaints) ? data.selfTaints : [];

  return <section className="sf-prov" data-testid="companion-provenance-panel">
    <style>{provenanceStyles}</style>
    <div className="sf-prov-head">
      <strong>来源与影响（只读）</strong>
      <span className="sf-prov-muted">线索</span>
    </div>
    <p className="sf-prov-sub">按记录间的引用关系列出，不等于这次回答用过它</p>

    <ul className="sf-prov-counts" aria-label="来源计数">
      {PROVENANCE_SOURCE_KINDS.map((kind) => <li key={kind} data-kind={kind}>
        {provenanceKindLabel(kind)} <strong>{Number(byKind[kind] ?? 0) || 0}</strong>
      </li>)}
      <li>关系边 <strong>{counts?.edges ?? 0}</strong></li>
      <li>记录版本 <strong>{data.record?.versionCount ?? 0}</strong></li>
    </ul>

    <div className="sf-prov-section">
      <h4>线索</h4>
      {data.truncated && <p className="sf-prov-warning" role="note">线索未取全，仅显示已取到的部分</p>}
      {visibleNodes.length === 0
        ? <p className="sf-prov-note">暂无节点线索。</p>
        : <ul className="sf-prov-nodes" aria-label="来源节点">
          {visibleNodes.map((node, index) => <li className="sf-prov-node" key={`${node.kind}:${node.id}:${index}`} data-kind={node.kind}>
            <span className="sf-prov-node-kind">{provenanceKindLabel(node.kind)}</span>
            <code className="sf-prov-node-id">{node.id}</code>
            <span className="sf-prov-node-status">{node.status ?? "—"}</span>
            <span className="sf-prov-node-via">{node.via}</span>
          </li>)}
        </ul>}
      {totalNodes > PROVENANCE_NODE_PAGE && <p className="sf-prov-note">仅示前 30，共 {totalNodes} 条</p>}
    </div>

    <div className="sf-prov-section">
      <h4>如果现在遗忘</h4>
      <p className="sf-prov-note">按现有来源关系推算，以实际遗忘结果为准。</p>
      {data.truncated && <p className="sf-prov-warning">线索未取全，推算可能不完整。</p>}
      {impact.groups.length === 0
        ? <p className="sf-prov-note">暂无可推算的关联影响。</p>
        : <ul className="sf-prov-impact-list" aria-label="可能的遗忘影响">
          {impact.groups.map((group) => <li className="sf-prov-impact" key={group.bucket} data-bucket={group.bucket}>
            <span>{group.label}：{group.count} 条</span>
            {group.ids.length > 0 && <span className="sf-prov-muted">（{previewIds(group)}）</span>}
          </li>)}
        </ul>}
    </div>

    <div className="sf-prov-section">
      <h4>已留存的遗忘痕迹</h4>
      <p className="sf-prov-note">已遗忘消息 {forgottenMessages.length} 条；已失效摘要 {staleSummaries.length} 条；自我修订污点 {selfTaints.length} 条。</p>
      {forgottenMessages.length > 0 && <ul className="sf-prov-nodes" aria-label="已遗忘消息">
        {forgottenMessages.map((item) => <li className="sf-prov-node" key={item.messageId}>
          <span className="sf-prov-node-kind">已遗忘消息</span><code className="sf-prov-node-id">{item.messageId}</code><span className="sf-prov-muted">{localTime(item.forgottenAt)}</span>
        </li>)}
      </ul>}
      {staleSummaries.length > 0 && <ul className="sf-prov-nodes" aria-label="已失效摘要">
        {staleSummaries.map((item) => <li className="sf-prov-node" key={item.summaryId}>
          <span className="sf-prov-node-kind">已失效摘要</span><code className="sf-prov-node-id">{item.summaryId}</code><span className="sf-prov-node-status">{item.status}</span>
        </li>)}
      </ul>}
      {selfTaints.length > 0 && <ul className="sf-prov-nodes" aria-label="自我修订污点">
        {selfTaints.map((item) => <li className="sf-prov-node" key={item.revisionId}>
          <span className="sf-prov-node-kind">自我修订污点</span><code className="sf-prov-node-id">{item.revisionId}</code><span className="sf-prov-muted">{localTime(item.taintedAt)}</span>
        </li>)}
      </ul>}
      {audits.length > 0 && <ul className="sf-prov-audits" aria-label="最近遗忘审计">
        {audits.map((audit) => <ForgetAuditLine key={`${audit.seq}:${audit.auditId}`} audit={audit} />)}
      </ul>}
      {audits.length === 0 && <p className="sf-prov-note">暂无遗忘审计。</p>}
    </div>
  </section>;
}
