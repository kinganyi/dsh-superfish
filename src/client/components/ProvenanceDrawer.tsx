/**
 * Global 2-Hop Provenance Drawer (`src/client/components/ProvenanceDrawer.tsx`).
 * Accessible from ANY console page or Cmd/Ctrl+K search hit.
 */
import { useEffect, useState, type ReactNode } from "react";
import { fetchSuperfish, type ProvenanceGraphDto } from "../api.ts";
import { Badge } from "./Primitives.tsx";

const KIND_LABELS: Readonly<Record<string, string>> = {
  memory: "记忆",
  vault_doc: "知识库文档",
  corpus_segment: "历史语料",
  event: "账本事件",
  doc: "项目文档",
  function: "职能",
  session: "会话",
  project: "项目",
  bot: "BOT",
};

export function ProvenanceDrawer(props: {
  readonly target: { readonly kind: string; readonly id: string } | null;
  readonly onNavigate: (kind: string, id: string) => void;
  readonly onClose: () => void;
}): ReactNode {
  const [graph, setGraph] = useState<ProvenanceGraphDto | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!props.target) {
      setGraph(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErr(null);
    void fetchSuperfish<ProvenanceGraphDto>(
      `/provenance/${encodeURIComponent(props.target.kind)}/${encodeURIComponent(props.target.id)}`,
    ).then((res) => {
      if (cancelled) return;
      setLoading(false);
      if (res.ok) setGraph(res.data);
      else setErr(res.message);
    });
    return () => { cancelled = true; };
  }, [props.target]);

  useEffect(() => {
    if (!props.target) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.target, props.onClose]);

  if (!props.target) return null;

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
          width: "min(460px, 92vw)",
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
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: 15 }}>两跳血缘溯源</strong>
            <Badge tone="accent">{KIND_LABELS[props.target.kind] ?? props.target.kind}</Badge>
          </div>
          <button type="button" className="sf-btn" onClick={props.onClose}>
            关闭 (Esc)
          </button>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
          {loading ? (
            <div style={{ color: "var(--sf-ink-3)", fontSize: 13 }}>正在解析两跳上下游关联…</div>
          ) : err ? (
            <div style={{ color: "var(--sf-danger)", fontSize: 13 }}>解析失败：{err}</div>
          ) : graph ? (
            <>
              {/* Root Node */}
              <div
                style={{
                  padding: "12px 14px",
                  borderRadius: 10,
                  background: "var(--sf-accent-soft)",
                  border: "1px solid var(--sf-accent-border)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <Badge tone="accent">当前节点</Badge>
                  <strong>{graph.root.title}</strong>
                </div>
                <div className="sf-mono" style={{ color: "var(--sf-ink-3)", marginTop: 3 }}>
                  {graph.root.kind}:{graph.root.id}
                </div>
                <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", marginTop: 6 }}>
                  {graph.root.excerpt}
                </div>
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
                        <Badge tone="neutral">{KIND_LABELS[edge.node.kind] ?? edge.node.kind}</Badge>
                        <strong style={{ fontSize: 13 }}>{edge.node.title}</strong>
                      </div>
                      <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{edge.rel} · {edge.node.excerpt}</div>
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
                      style={{ border: "1px solid var(--sf-border)" }}
                      onClick={() => props.onNavigate(edge.node.kind, edge.node.id)}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <Badge tone="neutral">{KIND_LABELS[edge.node.kind] ?? edge.node.kind}</Badge>
                        <strong style={{ fontSize: 12.5 }}>{edge.node.title}</strong>
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>{edge.rel}</div>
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
