/**
 * Global 2-Hop Provenance Drawer (`src/client/components/ProvenanceDrawer.tsx`).
 * Accessible from ANY console page or Cmd/Ctrl+K search hit.
 * Supports `admission` provenance nodes, full-text + neighbor context rendering for
 * `corpus_segment` nodes, and 100% natural-Chinese node/edge labeling.
 */
import { useEffect, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type CorpusNeighborSegmentDto,
  type CorpusSegmentProvenanceMetaDto,
  type ProvenanceGraphDto,
} from "../api.ts";
import {
  CORPUS_PRIVACY_TIER_ZH,
  CORPUS_ROLE_ZH,
  labelCorpusAdapter,
  labelProvenanceRel,
  PROVENANCE_KIND_ZH,
} from "../i18n-labels.ts";
import { Badge } from "./Primitives.tsx";

const FULL_TEXT_PREVIEW_CHARS = 420;

function normalizeProvenanceTarget(target: {
  readonly kind: string;
  readonly id: string;
}): { readonly kind: string; readonly id: string } {
  if (target.kind === "memory" && target.id.startsWith("adm_")) {
    return { kind: "admission", id: target.id };
  }
  return target;
}

function formatTs(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.slice(0, 19).replace("T", " ");
}

function readCorpusMeta(
  meta: Readonly<Record<string, unknown>> | undefined,
): CorpusSegmentProvenanceMetaDto | null {
  if (!meta || typeof meta !== "object") return null;
  return meta as CorpusSegmentProvenanceMetaDto;
}

function readNeighborList(raw: unknown): readonly CorpusNeighborSegmentDto[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is CorpusNeighborSegmentDto =>
      Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "number"),
  );
}

export function ProvenanceDrawer(props: {
  readonly target: { readonly kind: string; readonly id: string } | null;
  readonly onNavigate: (kind: string, id: string) => void;
  readonly onClose: () => void;
}): ReactNode {
  const [graph, setGraph] = useState<ProvenanceGraphDto | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [err, setErr] = useState<string | null>(null);
  const [showTechId, setShowTechId] = useState<boolean>(false);
  const [fullTextExpanded, setFullTextExpanded] = useState<boolean>(false);
  const [showNeighbors, setShowNeighbors] = useState<boolean>(false);

  const normalized = props.target ? normalizeProvenanceTarget(props.target) : null;

  useEffect(() => {
    if (!normalized) {
      setGraph(null);
      setErr(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErr(null);
    setGraph(null);
    setFullTextExpanded(false);
    setShowNeighbors(false);
    void fetchSuperfish<ProvenanceGraphDto>(
      `/provenance/${encodeURIComponent(normalized.kind)}/${encodeURIComponent(normalized.id)}`,
    ).then((res) => {
      if (cancelled) return;
      setLoading(false);
      if (res.ok) setGraph(res.data);
      else setErr(res.message);
    });
    return () => {
      cancelled = true;
    };
  }, [normalized?.kind, normalized?.id]);

  useEffect(() => {
    if (!props.target) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.target, props.onClose]);

  if (!normalized) return null;

  const isCorpusRoot = graph?.root.kind === "corpus_segment";
  const corpusMeta = isCorpusRoot ? readCorpusMeta(graph.root.meta) : null;
  const fullText = typeof corpusMeta?.fullText === "string" ? corpusMeta.fullText : "";
  const isLongFullText = fullText.length > FULL_TEXT_PREVIEW_CHARS;
  const displayedFullText =
    isLongFullText && !fullTextExpanded ? `${fullText.slice(0, FULL_TEXT_PREVIEW_CHARS)}…` : fullText;
  const contextBefore = readNeighborList(corpusMeta?.contextBefore);
  const contextAfter = readNeighborList(corpusMeta?.contextAfter);
  const totalNeighbors = contextBefore.length + contextAfter.length;

  return (
    <div
      role="dialog"
      aria-label="两跳血缘溯源抽屉"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 60,
        display: "flex",
        justifyContent: "flex-end",
        background: "rgba(16, 18, 22, 0.32)",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div
        style={{
          width: "min(520px, 92vw)",
          height: "100%",
          background: "var(--sf-surface)",
          borderLeft: "1px solid var(--sf-border)",
          boxShadow: "var(--sf-shadow-md)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            padding: "14px 18px",
            borderBottom: "1px solid var(--sf-border)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: 15 }}>两跳血缘溯源</strong>
            <Badge tone="accent">{PROVENANCE_KIND_ZH[normalized.kind] ?? normalized.kind}</Badge>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="sf-btn"
              style={{ fontSize: 11.5, padding: "4px 8px" }}
              onClick={() => setShowTechId((v) => !v)}
            >
              {showTechId ? "隐藏编号" : "技术编号"}
            </button>
            <button type="button" className="sf-btn" onClick={props.onClose}>
              关闭 (Esc)
            </button>
          </div>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
          {loading ? (
            <div style={{ color: "var(--sf-ink-3)", fontSize: 13 }}>正在解析两跳上下游关联…</div>
          ) : err ? (
            <div role="alert" style={{ color: "var(--sf-danger)", fontSize: 13 }}>
              溯源解析失败：{err}
            </div>
          ) : graph ? (
            <>
              {/* Root Node */}
              <div
                style={{
                  padding: "12px 14px",
                  borderRadius: 10,
                  background: "var(--sf-accent-soft)",
                  border: "1px solid var(--sf-accent-border)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Badge tone="accent">当前节点</Badge>
                  <Badge tone="neutral">{PROVENANCE_KIND_ZH[graph.root.kind] ?? graph.root.kind}</Badge>
                  {isCorpusRoot && corpusMeta?.role && (
                    <Badge tone="neutral">{CORPUS_ROLE_ZH[corpusMeta.role] ?? corpusMeta.role}</Badge>
                  )}
                  {isCorpusRoot && corpusMeta?.privacyTier && (
                    <Badge tone={corpusMeta.privacyTier === "owner_private" ? "warn" : "ok"}>
                      {CORPUS_PRIVACY_TIER_ZH[corpusMeta.privacyTier] ?? corpusMeta.privacyTier}
                    </Badge>
                  )}
                  <strong style={{ wordBreak: "break-word" }}>{graph.root.title}</strong>
                </div>

                {showTechId && (
                  <div className="sf-mono" style={{ color: "var(--sf-ink-3)", fontSize: 11 }}>
                    {graph.root.kind}:{graph.root.id}
                  </div>
                )}

                {/* Corpus Segment Detailed Source Card */}
                {isCorpusRoot && corpusMeta ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 3,
                        fontSize: 12,
                        color: "var(--sf-ink-2)",
                        padding: "8px 10px",
                        borderRadius: 8,
                        background: "var(--sf-surface)",
                        border: "1px solid var(--sf-border)",
                      }}
                    >
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        {corpusMeta.host && (
                          <span>
                            <strong>所属宿主：</strong>
                            {labelCorpusAdapter(corpusMeta.host)}
                          </span>
                        )}
                        {(corpusMeta.occurredAt || graph.root.timestamp) && (
                          <span className="sf-num">
                            <strong>发生时间：</strong>
                            {formatTs(corpusMeta.occurredAt ?? graph.root.timestamp)}
                          </span>
                        )}
                      </div>
                      {corpusMeta.title && (
                        <div>
                          <strong>会话标题：</strong>
                          {corpusMeta.title}
                        </div>
                      )}
                      {(corpusMeta.pointer || corpusMeta.loc) && (
                        <div className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                          门牌位置：{corpusMeta.pointer || `${corpusMeta.loc}${corpusMeta.part ? `.${corpusMeta.part}` : ""}`}
                        </div>
                      )}
                    </div>

                    {/* Full Text Viewer */}
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                          原始语料正文（{fullText.length} 字 · 非权威原始证据）
                        </span>
                        {isLongFullText && (
                          <button
                            type="button"
                            className="sf-btn"
                            style={{ fontSize: 11.5, padding: "2px 8px" }}
                            onClick={() => setFullTextExpanded((v) => !v)}
                          >
                            {fullTextExpanded ? "收起正文" : `展开全文 (${fullText.length} 字)`}
                          </button>
                        )}
                      </div>
                      <pre
                        className="sf-pre"
                        style={{
                          maxHeight: fullTextExpanded ? 420 : 210,
                          background: "var(--sf-surface)",
                          fontSize: 12.5,
                        }}
                      >
                        {displayedFullText || graph.root.excerpt || "（正文为空）"}
                      </pre>
                    </div>

                    {/* Neighbor Segments Context Preview */}
                    {totalNeighbors > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <button
                          type="button"
                          className="sf-btn"
                          style={{ alignSelf: "flex-start", fontSize: 11.5, padding: "3px 9px" }}
                          onClick={() => setShowNeighbors((v) => !v)}
                        >
                          {showNeighbors
                            ? "收起前后上下文邻段"
                            : `查看前后上下文邻段（前 ${contextBefore.length} 段 / 后 ${contextAfter.length} 段）`}
                        </button>

                        {showNeighbors && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                            {contextBefore.map((seg) => (
                              <button
                                key={`before:${seg.id}`}
                                type="button"
                                className="sf-list-item"
                                style={{
                                  padding: "7px 10px",
                                  border: "1px solid var(--sf-border)",
                                  background: "var(--sf-surface)",
                                }}
                                onClick={() => props.onNavigate("corpus_segment", String(seg.id))}
                              >
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, width: "100%" }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                    <Badge tone="neutral">上文</Badge>
                                    <Badge tone="neutral">{CORPUS_ROLE_ZH[seg.role] ?? seg.role}</Badge>
                                    <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>{seg.loc}</span>
                                  </div>
                                  <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                                    {formatTs(seg.occurredAt)}
                                  </span>
                                </div>
                                <div style={{ fontSize: 12, color: "var(--sf-ink-2)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                  {seg.text.length > 180 ? `${seg.text.slice(0, 180)}…` : seg.text}
                                </div>
                              </button>
                            ))}

                            <div
                              style={{
                                fontSize: 11,
                                color: "var(--sf-accent)",
                                fontWeight: 600,
                                textAlign: "center",
                                padding: "2px 0",
                              }}
                            >
                              ── 当前溯源片段 #{graph.root.id} ──
                            </div>

                            {contextAfter.map((seg) => (
                              <button
                                key={`after:${seg.id}`}
                                type="button"
                                className="sf-list-item"
                                style={{
                                  padding: "7px 10px",
                                  border: "1px solid var(--sf-border)",
                                  background: "var(--sf-surface)",
                                }}
                                onClick={() => props.onNavigate("corpus_segment", String(seg.id))}
                              >
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, width: "100%" }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                    <Badge tone="accent">下文</Badge>
                                    <Badge tone="neutral">{CORPUS_ROLE_ZH[seg.role] ?? seg.role}</Badge>
                                    <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>{seg.loc}</span>
                                  </div>
                                  <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                                    {formatTs(seg.occurredAt)}
                                  </span>
                                </div>
                                <div style={{ fontSize: 12, color: "var(--sf-ink-2)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                  {seg.text.length > 180 ? `${seg.text.slice(0, 180)}…` : seg.text}
                                </div>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
                    {graph.root.excerpt || "暂无摘要"}
                  </div>
                )}
              </div>

              {/* Hop 1 */}
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <strong style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
                  第一跳直接关联 ({graph.hop1.length})
                </strong>
                {graph.hop1.length === 0 ? (
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>暂无直接上下游关联。</div>
                ) : (
                  graph.hop1.map((edge, idx) => (
                    <button
                      key={`${edge.node.kind}:${edge.node.id}:${idx}`}
                      type="button"
                      className="sf-list-item"
                      style={{ border: "1px solid var(--sf-border)", background: "var(--sf-surface-subtle)" }}
                      onClick={() => props.onNavigate(edge.node.kind, edge.node.id)}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <Badge tone={edge.direction === "upstream" ? "ok" : edge.direction === "downstream" ? "accent" : "neutral"}>
                          {edge.direction === "upstream" ? "↑ 来源" : edge.direction === "downstream" ? "↓ 指向" : "↔ 关联"}
                        </Badge>
                        <Badge tone="neutral">{PROVENANCE_KIND_ZH[edge.node.kind] ?? edge.node.kind}</Badge>
                        <strong style={{ fontSize: 13 }}>{edge.node.title}</strong>
                      </div>
                      <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                        {labelProvenanceRel(edge.rel)}
                        {edge.node.excerpt ? ` · ${edge.node.excerpt}` : ""}
                      </div>
                      {showTechId && (
                        <div className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                          {edge.node.kind}:{edge.node.id}
                        </div>
                      )}
                    </button>
                  ))
                )}
              </div>

              {/* Hop 2 */}
              {graph.hop2.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <strong style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
                    第二跳扩展上下文 ({graph.hop2.length})
                  </strong>
                  {graph.hop2.map((edge, idx) => (
                    <button
                      key={`${edge.node.kind}:${edge.node.id}:${idx}`}
                      type="button"
                      className="sf-list-item"
                      style={{ border: "1px solid var(--sf-border)", background: "var(--sf-surface-subtle)" }}
                      onClick={() => props.onNavigate(edge.node.kind, edge.node.id)}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <Badge tone="neutral">{PROVENANCE_KIND_ZH[edge.node.kind] ?? edge.node.kind}</Badge>
                        <strong style={{ fontSize: 12.5 }}>{edge.node.title}</strong>
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                        {labelProvenanceRel(edge.rel)}
                        {edge.node.excerpt ? ` · ${edge.node.excerpt}` : ""}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
