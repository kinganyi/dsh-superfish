/**
 * Global `Cmd/Ctrl+K` Instant Federated Search Palette (`src/client/components/CommandPalette.tsx`).
 * Searches MemoryDB + Personal Vault + CorpusDB (strict KB-10 labeling) in real time
 * with request-sequence race protection, IME composition guards, and explicit error display.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { fetchSuperfish, type SearchHitDto, type SearchResponseDto } from "../api.ts";
import { useRequestGuard } from "../hooks/useRequestGuard.ts";
import { isImeComposing } from "../utils/keyboard.ts";
import { Badge } from "./Primitives.tsx";

export function CommandPalette(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onInspectProvenance: (kind: string, id: string) => void;
}): ReactNode {
  const [query, setQuery] = useState<string>("");
  const [includeCorpus, setIncludeCorpus] = useState<boolean>(true);
  const [result, setResult] = useState<SearchResponseDto | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const searchGuard = useRequestGuard();

  useEffect(() => {
    if (props.open) {
      const id = setTimeout(() => inputRef.current?.focus(), 20);
      return () => clearTimeout(id);
    }
    searchGuard.invalidate();
    setQuery("");
    setResult(null);
    setSearchError(null);
    setLoading(false);
    setActiveIdx(0);
    return undefined;
  }, [props.open, searchGuard]);

  useEffect(() => {
    if (!props.open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      searchGuard.invalidate();
      setResult(null);
      setSearchError(null);
      setLoading(false);
      return;
    }

    const token = searchGuard.next({ abortable: true });

    const timer = setTimeout(() => {
      setLoading(true);
      setSearchError(null);
      void fetchSuperfish<SearchResponseDto>(
        `/search?q=${encodeURIComponent(trimmed)}&includeCorpus=${includeCorpus ? "1" : "0"}&limit=15`,
        { signal: token.signal },
      ).then((res) => {
        if (!token.isCurrent()) return;
        setLoading(false);
        if (res.ok) {
          setResult(res.data);
          setSearchError(null);
          setActiveIdx(0);
        } else {
          setResult(null);
          setSearchError(res.message || "检索服务暂不可用，请稍后重试");
        }
      });
    }, 140);

    return () => {
      clearTimeout(timer);
      searchGuard.invalidate();
    };
  }, [props.open, query, includeCorpus, searchGuard]);

  if (!props.open) return null;

  const hits = result?.hits ?? [];
  const selectHit = (hit: SearchHitDto): void => {
    props.onClose();
    props.onInspectProvenance(hit.provenanceKind, hit.id);
  };

  return (
    <div
      role="dialog"
      aria-label="全局联合搜索"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 70,
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        paddingTop: "10vh",
        background: "rgba(16, 18, 22, 0.42)",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div
        style={{
          width: "min(680px, 94vw)",
          background: "var(--sf-surface)",
          border: "1px solid var(--sf-border-strong)",
          borderRadius: 13,
          boxShadow: "var(--sf-shadow-md)",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div style={{ padding: "12px 14px", borderBottom: "1px solid var(--sf-border)", display: "flex", alignItems: "center", gap: 10 }}>
          <input
            ref={inputRef}
            className="sf-input"
            style={{ flex: 1, border: "none", boxShadow: "none", fontSize: 14.5, padding: "4px 6px" }}
            placeholder="搜索项目、记忆、个人知识库、BOT 与职能（支持中文语义分词）…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                props.onClose();
              } else if (e.key === "ArrowDown" && hits.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % hits.length);
              } else if (e.key === "ArrowUp" && hits.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + hits.length) % hits.length);
              } else if (e.key === "Enter" && hits[activeIdx]) {
                e.preventDefault();
                selectHit(hits[activeIdx]!);
              }
            }}
          />
          <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "var(--sf-ink-2)", whiteSpace: "nowrap" }}>
            <input type="checkbox" checked={includeCorpus} onChange={(e) => setIncludeCorpus(e.target.checked)} />
            含历史语料
          </label>
          <button type="button" className="sf-btn" onClick={props.onClose}>Esc</button>
        </div>

        <div style={{ maxHeight: 420, overflowY: "auto", padding: 8 }}>
          {!query.trim() ? (
            <div style={{ padding: "18px 12px", fontSize: 13, color: "var(--sf-ink-3)", textAlign: "center" }}>
              输入关键词即可跨「记忆库 + 个人知识库 + 历史语料库」瞬时检索，按 Enter 查看两跳溯源。
            </div>
          ) : loading ? (
            <div style={{ padding: "18px 12px", fontSize: 13, color: "var(--sf-ink-3)", textAlign: "center" }}>
              检索中…
            </div>
          ) : searchError ? (
            <div role="alert" style={{ padding: "18px 12px", fontSize: 13, color: "var(--sf-danger)", textAlign: "center" }}>
              检索失败：{searchError}
            </div>
          ) : hits.length === 0 ? (
            <div style={{ padding: "18px 12px", fontSize: 13, color: "var(--sf-ink-3)", textAlign: "center" }}>
              未命中相关内容，可换更精简的关键词再试。
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              {result && (
                <div style={{ padding: "4px 8px 6px", fontSize: 11.5, color: "var(--sf-ink-3)", display: "flex", gap: 10 }}>
                  <span>记忆 {result.countsBySource.memory}</span>
                  <span>知识库 {result.countsBySource.vault}</span>
                  <span>历史语料（参考） {result.countsBySource.corpus}</span>
                </div>
              )}
              {hits.map((hit, idx) => (
                <button
                  key={`${hit.source}:${hit.id}`}
                  type="button"
                  className="sf-list-item"
                  data-active={idx === activeIdx}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => selectHit(hit)}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <Badge tone={hit.source === "memory" ? "accent" : hit.source === "vault" ? "ok" : "neutral"}>
                        {hit.source === "memory" ? "记忆" : hit.source === "vault" ? "知识库" : "历史语料"}
                      </Badge>
                      {!hit.aiVisible && <Badge tone="warn">仅自己可见</Badge>}
                      <strong style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {hit.title}
                      </strong>
                    </div>
                    <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>
                      {hit.scopeLabel}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--sf-ink-2)" }}>{hit.snippet}</div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
