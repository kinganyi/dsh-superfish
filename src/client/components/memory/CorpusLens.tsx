/**
 * Lens ③「语料」— live full-text search (`/n1/knowledge/corpus/search`, grouped by session),
 * facet-based source filter (`corpus/facets`), literal amber highlight via React <mark> (no HTML
 * injection), and a context InspectionPanel using `/provenance/corpus_segment/:id` with real
 * before/after turns, derived memories (two-hop) and an honest excerpt-to-proposal action.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { SfArrowRightIcon, SfButton, SfInput, SfSearchIcon } from "../ui/index.ts";
import { InspectionPanel } from "../scenes/index.ts";
import { UI_RESHAPE_ART_URLS } from "../../agent/home/portrait/assets/manifest.ts";
import { ArtFrame } from "./ArtFrame.tsx";
import {
  errorMessageOf,
  excerptCorpus,
  getCorpusFacets,
  getCorpusProvenance,
  getCorpusSegment,
  getCorpusTranscript,
  searchCorpus,
  type CorpusFacetHostDto,
  type CorpusFacetProjectDto,
} from "./liveMemoryApi.ts";
import {
  applyMaskedSegmentContext,
  applyMaskedTranscriptContext,
  corpusHostLabel,
  mapCorpusProvenance,
  mapCorpusSearch,
  type CorpusContextView,
} from "./memoryLiveMappers.ts";
import type { CorpusGroup, CorpusHit, ContextSnippet } from "./types.ts";

export interface CorpusJumpTarget {
  readonly segmentId?: string;
  readonly query?: string;
  readonly nonce: number;
}

export interface CorpusLensProps {
  readonly onOpenMemory: (memoryId: string) => void | Promise<unknown>;
  readonly onRevealProposal?: (proposalId: string) => void;
  readonly onJumpHandled?: () => void;
  readonly jumpTarget: CorpusJumpTarget | null;
  readonly onSidePanelChange: (open: boolean) => void;
  readonly onStatus: (message: string) => void;
}

type SourceFilter =
  | { readonly kind: "all" }
  | { readonly kind: "host"; readonly value: string }
  | { readonly kind: "project"; readonly value: string };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightQuery(text: string, query: string): ReactNode {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (terms.length === 0) return text;
  const re = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
  const lowered = terms.map((t) => t.toLowerCase());
  const parts = text.split(re);
  return parts.map((part, idx) =>
    lowered.includes(part.toLowerCase()) ? (
      <mark key={idx} data-testid="corpus-mark">
        {part}
      </mark>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

function safeHostId(host: string): string {
  const clean = host.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return clean || "host";
}

function ContextRow(props: { readonly seg: ContextSnippet; readonly current?: boolean; readonly query: string }): ReactElement {
  return (
    <div className="mem-timeline-item" data-current={props.current ? "true" : "false"}>
      <div className="mem-timeline-meta">
        <span className="mem-speaker-tag" data-speaker={props.seg.speaker}>
          {props.seg.speaker}
          {props.current ? " · 当前这段" : ""}
        </span>
        <span className="mem-timeline-time">{props.seg.time}</span>
      </div>
      <div className="mem-timeline-text">{highlightQuery(props.seg.text, props.query)}</div>
    </div>
  );
}

export function CorpusLens(props: CorpusLensProps): ReactElement {
  const { onOpenMemory, onRevealProposal, onJumpHandled, jumpTarget, onSidePanelChange, onStatus } = props;
  const [query, setQuery] = useState<string>("");
  const [filter, setFilter] = useState<SourceFilter>({ kind: "all" });
  const [hosts, setHosts] = useState<readonly CorpusFacetHostDto[]>([]);
  const [projects, setProjects] = useState<readonly CorpusFacetProjectDto[]>([]);
  const [facetsError, setFacetsError] = useState<string | null>(null);
  const [groups, setGroups] = useState<readonly CorpusGroup[]>([]);
  const [warnings, setWarnings] = useState<readonly string[]>([]);
  const [searchedQuery, setSearchedQuery] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const [contextTab, setContextTab] = useState("neighbors");
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [contextData, setContextData] = useState<CorpusContextView | null>(null);
  const [excerptBusy, setExcerptBusy] = useState(false);
  const [excerptError, setExcerptError] = useState<string | null>(null);
  const [excerptNotice, setExcerptNotice] = useState<string | null>(null);
  const [excerptProposalId, setExcerptProposalId] = useState<string | null>(null);

  const searchSeqRef = useRef(0);
  const contextSeqRef = useRef(0);
  const lastJumpNonceRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      searchSeqRef.current += 1;
      contextSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    onSidePanelChange(contextOpen);
  }, [contextOpen, onSidePanelChange]);

  useEffect(() => {
    return () => onSidePanelChange(false);
  }, [onSidePanelChange]);

  // Facets: real hosts[] / projects[] from the backend.
  useEffect(() => {
    let alive = true;
    void getCorpusFacets()
      .then((res) => {
        if (!alive) return;
        setHosts(res.hosts ?? []);
        setProjects(res.projects ?? []);
        setFacetsError(null);
      })
      .catch((cause) => {
        if (alive) setFacetsError(errorMessageOf(cause));
      });
    return () => {
      alive = false;
    };
  }, []);

  const runSearch = useCallback(async (rawQuery: string, activeFilter: SourceFilter): Promise<void> => {
    const q = rawQuery.trim();
    const seq = ++searchSeqRef.current;
    if (!q) {
      setGroups([]);
      setSearchedQuery("");
      setError(null);
      setLoading(false);
      setWarnings([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await searchCorpus({
        q,
        ...(activeFilter.kind === "host" ? { host: activeFilter.value } : {}),
        ...(activeFilter.kind === "project" ? { projectId: activeFilter.value } : {}),
        limit: 30,
      });
      if (seq !== searchSeqRef.current || !mountedRef.current) return;
      const view = mapCorpusSearch(res);
      setGroups(view.groups);
      setWarnings(view.warnings);
      setSearchedQuery(q);
    } catch (cause) {
      if (seq !== searchSeqRef.current || !mountedRef.current) return;
      setError(errorMessageOf(cause));
      setSearchedQuery(q);
      setGroups([]);
    } finally {
      if (seq === searchSeqRef.current && mountedRef.current) setLoading(false);
    }
  }, []);

  // Debounced search (300ms); stale responses are ignored via sequence numbers.
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      searchSeqRef.current += 1;
      setGroups([]);
      setSearchedQuery("");
      setError(null);
      setLoading(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      void runSearch(q, filter);
    }, 300);
    return () => clearTimeout(timer);
  }, [query, filter, runSearch]);

  const openContext = useCallback(async (segmentId: string): Promise<void> => {
    const numeric = Number(segmentId);
    const seq = ++contextSeqRef.current;
    setSelectedId(segmentId);
    setContextOpen(true);
    setContextTab("neighbors");
    setContextLoading(true);
    setContextError(null);
    setContextData(null);
    setExcerptError(null);
    setExcerptNotice(null);
    setExcerptProposalId(null);
    try {
      const graph = await getCorpusProvenance(segmentId);
      if (seq !== contextSeqRef.current || !mountedRef.current) return;
      const prov = mapCorpusProvenance(Number.isFinite(numeric) ? numeric : 0, graph);
      // Never show or excerpt the raw unmasked provenance text: use the masked transcript /
      // segment reader copies (corpus-transcript.ts:36-52) so the excerpt substring check passes.
      let maskedView: CorpusContextView | null = null;
      if (prov.host && prov.sessionId) {
        try {
          const transcript = await getCorpusTranscript({
            host: prov.host,
            sessionId: prov.sessionId,
            volumeId: prov.volumeId,
            anchorSegmentId: numeric,
            limit: 7,
          });
          maskedView = applyMaskedTranscriptContext(prov, transcript, numeric);
        } catch {
          maskedView = null;
        }
      }
      if (!maskedView) {
        try {
          const segment = await getCorpusSegment({ segmentId: numeric, volumeId: prov.volumeId });
          maskedView = applyMaskedSegmentContext(prov, segment);
        } catch (cause) {
          throw new Error(`获取已脱敏的原话文本失败：${errorMessageOf(cause)}`);
        }
      }
      if (!maskedView) throw new Error("没有找到这段原话的已脱敏文本");
      if (seq !== contextSeqRef.current || !mountedRef.current) return;
      setContextData(maskedView);
      onStatus("已打开这段原话的前后上下文");
    } catch (cause) {
      if (seq !== contextSeqRef.current || !mountedRef.current) return;
      setContextError(errorMessageOf(cause));
    } finally {
      if (seq === contextSeqRef.current && mountedRef.current) setContextLoading(false);
    }
  }, [onStatus]);

  // External jump: either run a query (`lens: corpus, query`) or open a specific segment.
  useEffect(() => {
    if (!jumpTarget || jumpTarget.nonce === lastJumpNonceRef.current) return;
    lastJumpNonceRef.current = jumpTarget.nonce;
    if (jumpTarget.query !== undefined) {
      setFilter({ kind: "all" });
      setQuery(jumpTarget.query);
      onStatus(`已在语料中检索「${jumpTarget.query}」`);
    }
    if (jumpTarget.segmentId) {
      void openContext(jumpTarget.segmentId);
    }
    onJumpHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTarget?.nonce]);

  const totalHits = useMemo(() => groups.reduce((sum, g) => sum + g.hitCount, 0), [groups]);

  const filters = useMemo(() => {
    if (hosts.length > 0) {
      return hosts.map((h) => ({
        key: `host:${h.host}`,
        label: `${corpusHostLabel(h.host)}${typeof h.count === "number" ? ` ${h.count}` : ""}`,
        testId: `corpus-source-${safeHostId(h.host)}`,
        active: filter.kind === "host" && filter.value === h.host,
        next: { kind: "host", value: h.host } as SourceFilter,
      }));
    }
    return projects.map((p) => ({
      key: `project:${p.id}`,
      label: p.name || "项目语料",
      testId: `corpus-source-project-${safeHostId(p.id)}`,
      active: filter.kind === "project" && filter.value === p.id,
      next: { kind: "project", value: p.id } as SourceFilter,
    }));
  }, [hosts, projects, filter]);

  const excerptNow = async (): Promise<void> => {
    if (!contextData || excerptBusy) return;
    setExcerptBusy(true);
    setExcerptError(null);
    setExcerptNotice(null);
    try {
      const res = await excerptCorpus({
        segmentId: contextData.segmentId,
        volumeId: contextData.volumeId || undefined,
        text: contextData.text,
      });
      if (!mountedRef.current) return;
      setExcerptProposalId(res.memoryId);
      setExcerptNotice("已摘录为待确认的记忆提案（还没有收进正式记忆），请到「记忆」里确认收下。");
      onStatus("已摘录为待确认的记忆提案");
    } catch (cause) {
      if (mountedRef.current) {
        const message = errorMessageOf(cause);
        setExcerptError(
          message.includes("摘录必须来自选中的原话")
            ? `${message}：原话里可能有已打码的敏感片段，请关闭后重新打开这段原话，再用脱敏后的整段文本摘录。`
            : message,
        );
      }
    } finally {
      if (mountedRef.current) setExcerptBusy(false);
    }
  };

  const activeGroupTitle = contextData?.sessionTitle || "";

  return (
    <div className="mem-corpus-wrap" data-testid="corpus-lens">
      <div className="mem-corpus-searchbar">
        <SfInput
          className="mem-corpus-input"
          data-testid="corpus-search-input"
          aria-label="搜索原话"
          placeholder="输入原话关键词"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void runSearch(query, filter);
            }
          }}
        />
        <div className="mem-chip-row" role="group" aria-label="按来源筛选原话">
          <button
            type="button"
            className="mem-chip"
            data-testid="corpus-source-all"
            aria-pressed={filter.kind === "all"}
            data-active={filter.kind === "all" ? "true" : "false"}
            onClick={() => setFilter({ kind: "all" })}
          >
            全部来源
          </button>
          {filters.map((f) => (
            <button
              key={f.key}
              type="button"
              className="mem-chip"
              data-testid={f.testId}
              aria-pressed={f.active}
              data-active={f.active ? "true" : "false"}
              onClick={() => setFilter(f.next)}
            >
              {f.label}
            </button>
          ))}
        </div>
        <span className="mem-corpus-hitcount" data-testid="corpus-hit-count">
          {loading
            ? "正在检索…"
            : searchedQuery
              ? `显示 ${groups.length} 组结果 · 命中 ${totalHits} 段`
              : "输入关键词后开始检索"}
        </span>
      </div>

      {facetsError ? (
        <div className="mem-inline-error" role="alert" data-testid="corpus-facets-error">
          来源筛选项读取失败：{facetsError}
        </div>
      ) : null}

      {query.trim() === "" ? (
        <div className="mem-corpus-empty" data-testid="corpus-initial-hint">
          <ArtFrame
            src={UI_RESHAPE_ART_URLS.stillLife}
            alt="画本与植物静物水彩插画"
            className="mem-corpus-empty-frame"
            position="center 62%"
            eager
          />
          <div className="mem-empty-copy">
            <span className="mem-category-chip"><SfSearchIcon size={16} />原话检索</span>
            <h3>输入一个关键词，找回当时的原话</h3>
            <p>检索会按会话分组展示命中的原话切片；点开任意一段，可以查看前后对话和它后来沉淀成了什么。</p>
          </div>
        </div>
      ) : error ? (
        <div className="mem-inline-error mem-corpus-error" role="alert" data-testid="corpus-error">
          <span>检索失败：{error}</span>
          <SfButton variant="secondary" size="sm" onClick={() => void runSearch(query, filter)}>
            重试
          </SfButton>
        </div>
      ) : (loading || searchedQuery !== query.trim()) && groups.length === 0 ? (
        <div className="mem-origin-card" data-testid="corpus-loading" role="status">
          正在检索原话…
        </div>
      ) : searchedQuery && groups.length === 0 ? (
        <div className="mem-corpus-empty" data-testid="corpus-empty-search">
          <ArtFrame
            src={UI_RESHAPE_ART_URLS.stillLife}
            alt="画本与植物静物水彩插画"
            className="mem-corpus-empty-frame"
            position="center 62%"
            eager
          />
          <div className="mem-empty-copy">
            <span className="mem-category-chip"><SfSearchIcon size={16} />原话检索</span>
            <h3>这段范围内没找到相关原话</h3>
            <p>换一个词试试，或者清空关键词与来源筛选，重新检索全部原话切片。</p>
            <div>
              <SfButton
                variant="primary"
                data-testid="corpus-clear-filter"
                onClick={() => {
                  setQuery("");
                  setFilter({ kind: "all" });
                  onStatus("已清空语料筛选条件");
                }}
              >
                清空筛选
              </SfButton>
            </div>
          </div>
        </div>
      ) : (
        <>
          {warnings.length > 0 ? (
            <div className="mem-tools-muted" data-testid="corpus-warnings">
              提示：{warnings.join("；")}
            </div>
          ) : null}
          <div className="mem-corpus-list" data-testid="corpus-segment-list" role="list" aria-label="原话切片列表">
            {groups.map((group) => (
              <section
                key={`${group.host}:${group.sessionId}`}
                className="mem-corpus-group"
                data-testid={`corpus-group-${safeHostId(group.host)}-${group.sessionId}`}
                aria-label={`会话 ${group.title}`}
              >
                <header className="mem-corpus-group-head">
                  <div className="mem-corpus-group-title">
                    <span className="mem-source-pill" data-source={group.sourceLabel}>
                      {group.sourceLabel}
                    </span>
                    <strong>{group.title}</strong>
                  </div>
                  <span className="mem-corpus-group-meta">
                    命中 {group.hitCount} 段 · 本次显示最近 {group.hits.length} 条
                    {group.lastEventAt ? ` · 最近 ${group.lastEventAt}` : ""}
                  </span>
                </header>
                {group.hits.map((hit: CorpusHit) => {
                  const isSelected = selectedId === hit.id && contextOpen;
                  return (
                    <article
                      key={hit.id}
                      role="listitem"
                      className="mem-corpus-strip"
                      data-testid={`corpus-seg-${hit.id}`}
                      data-selected={isSelected ? "true" : "false"}
                      data-segment-id={hit.id}
                    >
                      <div className="mem-corpus-left-tag">
                        <span className="mem-source-pill" data-source={hit.source}>
                          {hit.source}
                        </span>
                        <span className="mem-corpus-time">
                          {hit.dateLabel} {hit.time}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="mem-corpus-main"
                        data-testid={`corpus-select-${hit.id}`}
                        onClick={() => void openContext(hit.id)}
                      >
                        <span className="mem-corpus-speaker">
                          {hit.speaker} · {hit.sessionName}
                        </span>
                        <span className="mem-corpus-text">{highlightQuery(hit.snippet, searchedQuery || query)}</span>
                      </button>
                      <SfButton
                        variant={isSelected ? "secondary" : "ghost"}
                        size="sm"
                        data-testid={`corpus-context-btn-${hit.id}`}
                        onClick={() => void openContext(hit.id)}
                      >
                        查看上下文
                      </SfButton>
                    </article>
                  );
                })}
              </section>
            ))}
          </div>
        </>
      )}

      <InspectionPanel
        open={contextOpen && selectedId !== null}
        onClose={() => setContextOpen(false)}
        title="原话上下文"
        subtitle={
          contextData
            ? `${activeGroupTitle || "来源会话"}${contextData.occurredAt ? ` · ${contextData.occurredAt}` : ""}`
            : undefined
        }
        tabs={[
          { id: "neighbors", label: "前后对话" },
          { id: "source-info", label: "来源信息" },
        ]}
        activeTab={contextTab}
        onTabChange={(id) => setContextTab(id === "source-info" ? "source-info" : "neighbors")}
        footer={
          contextOpen && selectedId !== null ? (
            <div className="mem-corpus-sediment" data-testid="corpus-sediment-block">
              <div className="mem-panel-subhead">这段原话后来沉淀成了什么</div>
              {contextLoading ? (
                <div className="mem-origin-card" role="status">
                  正在读取关联记忆…
                </div>
              ) : contextError ? (
                <div className="mem-origin-card">上下文读取失败，暂时无法确认关联记忆。</div>
              ) : contextData && contextData.relatedMemories.length > 0 ? (
                contextData.relatedMemories.map((m, idx) => (
                  <button
                    key={m.id}
                    type="button"
                    className="mem-sediment-card"
                    data-testid={idx === 0 ? "corpus-jump-memory" : `corpus-jump-memory-${m.id}`}
                    data-target-memory={m.id}
                    onClick={() => {
                      setContextOpen(false);
                      void onOpenMemory(m.id);
                    }}
                  >
                    <span className="mem-sediment-text">
                      <span className="mem-sediment-kind">关联记忆 · 点按跳回记忆</span>
                      <span className="mem-sediment-title">{m.title}</span>
                    </span>
                    <SfArrowRightIcon size={18} />
                  </button>
                ))
              ) : (
                <div className="mem-origin-card" data-testid="corpus-no-related-memory">
                  暂未找到由此段原话沉淀的记忆。
                </div>
              )}
              {contextData && !contextLoading ? (
                <div className="mem-proposal-actions">
                  <SfButton
                    variant="secondary"
                    size="sm"
                    data-testid="corpus-excerpt-btn"
                    disabled={excerptBusy}
                    onClick={() => void excerptNow()}
                  >
                    {excerptBusy ? "正在摘录…" : "摘录为待确认提案"}
                  </SfButton>
                  {excerptProposalId && onRevealProposal ? (
                    <SfButton
                      variant="primary"
                      size="sm"
                      data-testid="corpus-goto-proposal"
                      onClick={() => {
                        setContextOpen(false);
                        onRevealProposal(excerptProposalId);
                      }}
                    >
                      去确认收进
                    </SfButton>
                  ) : null}
                </div>
              ) : null}
              {excerptError ? (
                <div className="mem-inline-error" role="alert" data-testid="corpus-excerpt-error">
                  摘录失败：{excerptError}
                </div>
              ) : null}
              {excerptNotice ? (
                <div className="mem-tools-note" role="status" data-testid="corpus-excerpt-notice">
                  {excerptNotice}
                </div>
              ) : null}
            </div>
          ) : undefined
        }
      >
        {contextLoading ? (
          <div className="mem-origin-card" data-testid="corpus-context-loading" role="status">
            正在读取前后原话…
          </div>
        ) : contextError ? (
          <div className="mem-inline-error" role="alert" data-testid="corpus-context-error">
            <span>读取上下文失败：{contextError}</span>
            <SfButton
              variant="secondary"
              size="sm"
              onClick={() => {
                if (selectedId) void openContext(selectedId);
              }}
            >
              重试
            </SfButton>
          </div>
        ) : contextData && contextTab === "neighbors" ? (
          <>
            <div className="mem-ctx-session">
              来源会话：{contextData.sessionTitle || "来源会话"} · 前后原话
            </div>
            <div className="mem-timeline" data-testid="corpus-context-timeline">
              {contextData.before.map((s, idx) => (
                <ContextRow key={`b-${idx}`} seg={s} query={searchedQuery || query} />
              ))}
              <ContextRow
                seg={{
                  speaker: contextData.roleLabel,
                  time: contextData.occurredAt,
                  text: contextData.text || contextData.excerpt,
                }}
                current
                query={searchedQuery || query}
              />
              {contextData.after.map((s, idx) => (
                <ContextRow key={`a-${idx}`} seg={s} query={searchedQuery || query} />
              ))}
            </div>
            {contextData.before.length === 0 && contextData.after.length === 0 ? (
              <div className="mem-tools-muted" data-testid="corpus-no-neighbors">
                这条记录没有可用的前后对话，只展示当前这一段。
              </div>
            ) : null}
          </>
        ) : contextData ? (
          <>
            <div className="mem-field-label">出处档案</div>
            <div className="mem-origin-card" data-testid="corpus-source-info">
              来源端：{corpusHostLabel(contextData.host)}
              <br />
              来源会话：{contextData.sessionTitle || "未知会话"}
              <br />
              时间：{contextData.occurredAt || "未知"}
              <br />
              说话人：{contextData.roleLabel}
              <br />
              段落编号：{contextData.segmentId}
            </div>
          </>
        ) : null}
      </InspectionPanel>
    </div>
  );
}
