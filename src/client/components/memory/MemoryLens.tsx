/**
 * Lens ①「记忆」— main exhibit paper note + admission proposals + memory star-cluster gallery.
 * Live data only: visibility PATCH with rollback, edit via supersede POST /memories,
 * admission adopt / inline-edit adopt / snooze / preflight, lazy evidence & context provenance.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import {
  SfArrowRightIcon,
  SfButton,
  SfChevronDownIcon,
  SfChevronUpIcon,
  SfClockIcon,
  SfEditIcon,
  SfInput,
  SfSparkleIcon,
  SfSwitch,
  SfTextarea,
} from "../ui/index.ts";
import { FocusCorners, InspectionPanel } from "../scenes/index.ts";
import { SfLoading } from "../SfLoading.tsx";
import { UI_RESHAPE_ART_URLS } from "../../agent/home/portrait/assets/manifest.ts";
import { ArtFrame, PaperGrain, StarGlyph } from "./ArtFrame.tsx";
import { errorMessageOf, getMemoryProvenance } from "./liveMemoryApi.ts";
import {
  mapMemoryProvenance,
  memoryCategorySlug,
  proposalExcerpt,
  type MemoryContextView,
} from "./memoryLiveMappers.ts";
import type { ContextSnippet, MemoryItem, MemoryProposal } from "./types.ts";
import type { MemoryCollection } from "./useMemoryCollection.ts";

export interface MemoryLensProps {
  readonly collection: MemoryCollection;
  readonly onSidePanelChange: (open: boolean) => void;
  readonly onStatus: (message: string) => void;
  readonly openSession?: (sessionIdOrUid: string) => void;
  readonly focusProposalId?: string | null;
  readonly onProposalFocusHandled?: () => void;
}

/** UI-only: how long a successfully accepted card fades out before its snapshot is removed. */
const PROPOSAL_LEAVE_MS = 260;

interface LeavingProposal {
  readonly proposal: MemoryProposal;
  readonly edited: boolean;
  readonly top: number;
  readonly left: number;
  readonly width: number;
}

interface CapturedProposal {
  readonly snapshot: MemoryProposal;
  readonly top: number;
  readonly left: number;
  readonly width: number;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function dotColor(category: string): string {
  const slug = memoryCategorySlug(category);
  if (slug === "preference" || slug === "rule" || slug === "identity") return "var(--mem-gold)";
  if (slug === "lesson") return "var(--mem-coral)";
  if (slug === "procedure" || slug === "artifact") return "var(--mem-blue-node)";
  return "var(--sf-accent)";
}

function TimelineRow({ item, current }: { readonly item: ContextSnippet; readonly current?: boolean }): ReactElement {
  return (
    <div className="mem-timeline-item" data-current={current ? "true" : "false"}>
      <div className="mem-timeline-meta">
        <span className="mem-speaker-tag" data-speaker={item.speaker}>
          {item.speaker}
          {current ? " · 当时的原话" : ""}
        </span>
        <span className="mem-timeline-time">{item.time}</span>
      </div>
      <div className="mem-timeline-text">{item.text}</div>
    </div>
  );
}

export function MemoryLens(props: MemoryLensProps): ReactElement {
  const { collection, onSidePanelChange, onStatus, openSession, focusProposalId, onProposalFocusHandled } = props;
  const item = collection.selectedMemory;
  const editing = item ? collection.editingMemoryId === item.id && collection.memoryDrafts[item.id] !== undefined : false;
  const draftBody = item ? collection.memoryDrafts[item.id] ?? item.body : "";
  const editProposalId =
    collection.editingProposalId && collection.proposalDrafts[collection.editingProposalId]
      ? collection.editingProposalId
      : null;
  const editProposalDraft = editProposalId ? collection.proposalDrafts[editProposalId] : null;
  const editProposalTitle = editProposalDraft?.title ?? "";
  const editProposalBody = editProposalDraft?.body ?? "";
  const [contextOpen, setContextOpen] = useState(false);
  const [contextTab, setContextTab] = useState("quote-context");
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [contextData, setContextData] = useState<MemoryContextView | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const rightRef = useRef<HTMLDivElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const lastScrollNonceRef = useRef(0);
  const [pulseKey, setPulseKey] = useState(1);
  const [expandedEvidence, setExpandedEvidence] = useState<readonly string[]>([]);
  const [expandedFull, setExpandedFull] = useState<readonly string[]>([]);
  const [proposalEditError, setProposalEditError] = useState<string | null>(null);
  const [flashProposalId, setFlashProposalId] = useState<string | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const contextSeqRef = useRef(0);
  const [leaving, setLeaving] = useState<LeavingProposal | null>(null);
  const leavingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ readonly id: string | null; readonly nonce: number } | null>(
    null,
  );
  const focusNonceRef = useRef(0);

  useEffect(() => {
    onSidePanelChange(contextOpen);
  }, [contextOpen, onSidePanelChange]);

  useEffect(() => {
    return () => onSidePanelChange(false);
  }, [onSidePanelChange]);

  useEffect(() => {
    setEditError(null);
    setEditSaving(false);
  }, [item?.id]);

  // Scroll to the extracted proposal once it has actually rendered after the inbox refresh,
  // keep a visible highlight for a few seconds, then release the parent focus signal.
  useEffect(() => {
    if (!focusProposalId) return;
    const card = document.querySelector<HTMLElement>(`[data-testid="proposal-card-${focusProposalId}"]`);
    if (!card) return;
    setFlashProposalId(focusProposalId);
    try {
      if (typeof card.scrollIntoView === "function") card.scrollIntoView({ block: "nearest" });
    } catch {
      /* jsdom / no layout */
    }
    onProposalFocusHandled?.();
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setFlashProposalId(null), 4000);
  }, [focusProposalId, collection.proposals, onProposalFocusHandled]);

  useEffect(
    () => () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      if (leavingTimerRef.current) clearTimeout(leavingTimerRef.current);
    },
    [],
  );

  // After a successful accept the hook drops the accepted card from `proposals`; move keyboard
  // focus onto the next pending card's primary action (or the queue heading when it was the last).
  useEffect(() => {
    if (!focusRequest) return;
    const section = sectionRef.current;
    if (!section) return;
    const target = focusRequest.id
      ? section.querySelector<HTMLElement>(`[data-testid="proposal-accept-${focusRequest.id}"]`)
      : null;
    const element = target ?? section;
    try {
      element.focus({ preventScroll: true });
      if (target && typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "nearest" });
    } catch {
      /* jsdom / no layout */
    }
    setFocusRequest(null);
  }, [focusRequest, collection.proposals]);

  const loadContext = useCallback(async (entryId: string): Promise<void> => {
    const seq = ++contextSeqRef.current;
    setContextLoading(true);
    setContextError(null);
    setContextData(null);
    try {
      const graph = await getMemoryProvenance(entryId);
      if (seq !== contextSeqRef.current) return;
      setContextData(mapMemoryProvenance(graph));
    } catch (cause) {
      if (seq !== contextSeqRef.current) return;
      setContextData(null);
      setContextError(`读取来源上下文失败：${errorMessageOf(cause)}`);
    } finally {
      if (seq === contextSeqRef.current) setContextLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!contextOpen || !item?.id) return;
    void loadContext(item.id);
  }, [contextOpen, item?.id, loadContext]);

  useLayoutEffect(() => {
    const target = collection.cardScrollTarget;
    if (!target || target.nonce === lastScrollNonceRef.current) return;
    lastScrollNonceRef.current = target.nonce;
    const scroller = rightRef.current;
    if (!scroller) return;
    const card = scroller.querySelector<HTMLElement>(`[data-testid="memory-tag-${target.id}"]`);
    if (!card) return;
    const gr = scroller.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    if (gr.height <= 0) return; // jsdom (no layout box): nothing to scroll
    if (cr.bottom > gr.bottom - 6) {
      scroller.scrollTop += cr.bottom - (gr.bottom - 6);
    } else if (cr.top < gr.top + 2) {
      scroller.scrollTop -= gr.top + 2 - cr.top;
    }
  }, [collection.cardScrollTarget, collection.filteredMemories]);

  const handleSelectTag = (id: string): void => {
    collection.selectMemory(id);
    setPulseKey((k) => k + 1);
    onStatus("已选中这条记忆");
  };

  const captureLeaving = (proposalId: string): CapturedProposal | null => {
    const snapshot = collection.proposals.find((p) => p.id === proposalId);
    if (!snapshot) return null;
    const section = sectionRef.current;
    const card = section?.querySelector<HTMLElement>(`[data-testid="proposal-card-${proposalId}"]`);
    let top = 0;
    let left = 0;
    let width = 0;
    if (section && card) {
      const sr = section.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      if (sr.width > 0 && cr.width > 0) {
        top = Math.max(0, cr.top - sr.top);
        left = Math.max(0, cr.left - sr.left);
        width = cr.width;
      }
    }
    return { snapshot, top, left, width };
  };

  /** Next pending card after `proposalId` (fall back to the first other pending card, else queue). */
  const nextPendingProposalId = (proposalId: string): string | null => {
    const ordered = collection.proposals.filter((p) => p.status === "pending");
    const index = ordered.findIndex((p) => p.id === proposalId);
    const next = ordered.slice(index + 1).find((p) => p.id !== proposalId) ?? ordered.find((p) => p.id !== proposalId) ?? null;
    return next?.id ?? null;
  };

  /** Focus a card's primary action (or the queue heading when no pending card remains). */
  const focusProposalAction = (proposalId: string | null): void => {
    const section = sectionRef.current;
    if (!section) return;
    const target = proposalId
      ? section.querySelector<HTMLElement>(`[data-testid="proposal-accept-${proposalId}"]`)
      : null;
    const element = target ?? section;
    try {
      element.focus({ preventScroll: true });
    } catch {
      /* jsdom / no layout */
    }
  };

  const settleAccepted = (proposalId: string, captured: CapturedProposal | null, edited: boolean): void => {
    // The next card in the pending queue takes over; when this was the last one, focus the queue.
    const nextId = nextPendingProposalId(proposalId);
    focusNonceRef.current += 1;
    setFocusRequest({ id: nextId, nonce: focusNonceRef.current });
    setExpandedFull((prev) => prev.filter((id) => id !== proposalId));
    setExpandedEvidence((prev) => prev.filter((id) => id !== proposalId));
    setProposalEditError(null);

    if (leavingTimerRef.current) {
      clearTimeout(leavingTimerRef.current);
      leavingTimerRef.current = null;
    }
    if (captured && !prefersReducedMotion()) {
      // UI-only snapshot: out of flow, aria-hidden, fades 260ms while the queue already moved on.
      setLeaving({
        proposal: captured.snapshot,
        edited,
        top: captured.top,
        left: captured.left,
        width: captured.width,
      });
      leavingTimerRef.current = setTimeout(() => {
        setLeaving(null);
        leavingTimerRef.current = null;
      }, PROPOSAL_LEAVE_MS + 60);
    } else {
      setLeaving(null);
    }
  };

  const handleAccept = async (proposalId: string): Promise<void> => {
    if (collection.proposalBusyId !== null && collection.proposalBusyId !== proposalId) return;
    const captured = captureLeaving(proposalId);
    // Move keyboard focus to the next card's action BEFORE this card's own button turns natively
    // disabled: a disabled focused button would drop focus to BODY for the whole in-flight window.
    // The next action stays focusable (aria-disabled only), so Enter can continue the queue.
    focusProposalAction(nextPendingProposalId(proposalId));
    const newId = await collection.acceptProposal(proposalId);
    if (!newId) {
      // Failure: the card stays exactly where it was; keep focus on its main action once the
      // busy state has re-enabled it.
      setTimeout(() => {
        focusProposalAction(proposalId);
      }, 0);
      return;
    }
    setPulseKey((k) => k + 1);
    settleAccepted(proposalId, captured, false);
  };

  const handleSaveEditedProposal = async (proposalId: string): Promise<void> => {
    const draft = collection.proposalDrafts[proposalId];
    const prop = collection.proposals.find((p) => p.id === proposalId);
    if (!draft || !draft.title.trim() || !draft.body.trim()) {
      setProposalEditError("标题和正文都不能为空，写完整后再收下");
      return;
    }
    const title = draft.title.trim();
    const body = draft.body.trim();
    if (prop && title === prop.title && body === prop.summary) {
      collection.cancelProposalEdit(proposalId);
      setProposalEditError(null);
      return;
    }
    setProposalEditError(null);
    const captured = captureLeaving(proposalId);
    const newId = await collection.acceptProposal(proposalId, { title, body });
    if (!newId) return;
    setPulseKey((k) => k + 1);
    settleAccepted(proposalId, captured, true);
  };

  const handleSaveMemory = async (): Promise<void> => {
    if (!item || editSaving) return;
    if (!draftBody.trim()) {
      setEditError("正文不能为空，写点内容再保存（或点取消放弃修改）");
      try {
        editTextareaRef.current?.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
      return;
    }
    setEditSaving(true);
    setEditError(null);
    const ok = await collection.saveMemoryDraft(item.id);
    setEditSaving(false);
    if (ok) {
      setEditError(null);
    } else {
      setEditError(null);
      try {
        editTextareaRef.current?.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  };

  const shownEditError = editing ? editError ?? collection.actionError : null;

  const quoteSnippet = contextData?.quotes[0] ?? null;
  const selectedTitle = item?.title ?? "";

  return (
    <div className="mem-memory-grid" data-testid="memory-lens">
      {/* Left: main exhibit paper note + still-life art strip */}
      <div className="mem-memory-left">
        {collection.actionError ? (
          <div className="mem-alert" role="alert" data-testid="memory-action-error">
            <span>{collection.actionError}</span>
            <SfButton variant="ghost" size="sm" data-testid="memory-action-error-dismiss" onClick={collection.clearActionError}>
              知道了
            </SfButton>
          </div>
        ) : null}

        {collection.memoriesLoading && collection.memories.length === 0 ? (
          <div className="mem-exhibit-card mem-exhibit-placeholder" data-testid="memory-loading">
            <SfLoading scene="memory" variant="block" label="正在读取记忆…" delayMs={120} testId="memory-loading-view" />
          </div>
        ) : collection.memoriesError && collection.memories.length === 0 ? (
          <div className="mem-exhibit-card mem-exhibit-placeholder" role="alert" data-testid="memory-load-error">
            <h2 className="mem-exhibit-title">记忆暂时没有读出来</h2>
            <p className="mem-exhibit-body">{collection.memoriesError}</p>
            <div className="mem-proposal-actions">
              <SfButton variant="primary" data-testid="memory-retry" onClick={() => void collection.refresh()}>
                重试
              </SfButton>
            </div>
          </div>
        ) : !item ? (
          <article className="mem-exhibit-card mem-exhibit-placeholder" data-testid="memory-empty-state" aria-label="还没有记忆">
            <PaperGrain id="mem-empty-grain" />
            <FocusCorners active inset={10} pulseKey={pulseKey} />
            <div className="mem-exhibit-inner">
              <div className="mem-source-line">
                <span className="mem-source-label">
                  <SfClockIcon size={16} />
                  记忆书架还空着
                </span>
              </div>
              <h2 className="mem-exhibit-title">这里还没有收进记忆</h2>
              <p className="mem-exhibit-body">
                把确认过的偏好、经验和方法收进来，下一次开场就能直接用上；右侧待你确认的提案收下后也会出现在这里。
              </p>
              <div className="mem-memory-empty-art">
                <ArtFrame
                  src={UI_RESHAPE_ART_URLS.stillLife}
                  alt="画本与植物静物水彩插画"
                  className="mem-art-strip-frame"
                  position="center 60%"
                  eager
                />
              </div>
            </div>
          </article>
        ) : (
          <article
            className="mem-exhibit-card"
            data-testid="memory-exhibit"
            data-memory-id={item.id}
            aria-label="当前记忆纸笺"
          >
            <PaperGrain id="mem-exhibit-grain" />
            <FocusCorners active inset={10} pulseKey={pulseKey} />
            <div className="mem-exhibit-inner" key={item.id}>
              <div className="mem-source-line">
                <span className="mem-source-label">
                  <SfClockIcon size={16} />
                  {item.sourceLabel}
                </span>
                <span className="mem-chip-row" style={{ flexWrap: "nowrap" }}>
                  <span className="mem-category-chip" data-cat={item.category}>
                    {item.category}
                  </span>
                </span>
              </div>

              <h2 className="mem-exhibit-title" data-testid="memory-exhibit-title">
                {item.title}
              </h2>

              {editing ? (
                <div className="mem-edit-box">
                  <SfTextarea
                    ref={editTextareaRef}
                    className="mem-edit-textarea"
                    data-testid="memory-edit-textarea"
                    aria-label="编辑记忆正文"
                    aria-invalid={shownEditError ? true : undefined}
                    value={draftBody}
                    onChange={(e) => {
                      collection.setMemoryDraft(item.id, e.target.value);
                      if (editError) setEditError(null);
                      if (collection.actionError) collection.clearActionError();
                    }}
                    rows={3}
                    maxAutoHeight={190}
                  />
                  {shownEditError ? (
                    <div className="mem-inline-error" data-testid="memory-edit-error" role="alert">
                      {shownEditError}
                    </div>
                  ) : null}
                  <div className="mem-proposal-actions">
                    <SfButton
                      variant="primary"
                      size="sm"
                      data-testid="memory-edit-save"
                      disabled={editSaving}
                      onClick={() => void handleSaveMemory()}
                    >
                      {editSaving ? "保存中…" : "保存"}
                    </SfButton>
                    <SfButton
                      variant="secondary"
                      size="sm"
                      data-testid="memory-edit-cancel"
                      disabled={editSaving}
                      onClick={() => {
                        collection.cancelMemoryEdit(item.id);
                        setEditError(null);
                      }}
                    >
                      取消
                    </SfButton>
                  </div>
                </div>
              ) : (
                <p className="mem-exhibit-body" data-testid="memory-exhibit-body">
                  {item.body}
                </p>
              )}

              <div className="mem-quote-block" data-loaded={quoteSnippet ? "true" : "false"}>
                <div className="mem-quote-label">
                  <span>当时的原话</span>
                  <span>{quoteSnippet ? contextData?.sessionName || item.sessionName : "来源记录"}</span>
                </div>
                {quoteSnippet ? (
                  <p className="mem-quote-text" data-testid="memory-exhibit-quote">
                    「{quoteSnippet.text}」
                  </p>
                ) : (
                  <p className="mem-quote-text mem-quote-hint" data-testid="memory-exhibit-quote-hint">
                    点「查看上下文」从来源记录里读取当时的原话与前后对话。
                  </p>
                )}
                <div className="mem-quote-foot">
                  <span className="mem-quote-time">{quoteSnippet?.time || ""}</span>
                  <SfButton
                    variant="secondary"
                    size="sm"
                    data-testid="memory-open-context"
                    icon={<SfArrowRightIcon size={16} />}
                    onClick={() => {
                      setContextOpen(true);
                      setContextTab("quote-context");
                    }}
                  >
                    查看上下文
                  </SfButton>
                </div>
              </div>

              <div className="mem-meta-strip" data-testid="memory-meta-strip">
                <div className="mem-meta-row">
                  <span className="mem-meta-label">标签</span>
                  <span className="mem-tag-badges">
                    {item.tags.length > 0 ? (
                      item.tags.map((t) => (
                        <span key={t} className="mem-tag-pill">
                          {t}
                        </span>
                      ))
                    ) : (
                      <span className="mem-meta-value">暂无标签</span>
                    )}
                  </span>
                </div>
                <div className="mem-meta-row">
                  <span className="mem-meta-label">生效方式</span>
                  <span className="mem-meta-value" data-testid="memory-inject-mode">
                    {item.aiVisible ? "随相关回合自动注入 AI 上下文" : "不注入 AI 上下文，仅手动检索可见"}
                  </span>
                </div>
              </div>

              <div className="mem-exhibit-controls">
                <div className="mem-controls-row">
                  <SfSwitch
                    id="memory-ai-switch"
                    checked={item.aiVisible}
                    label={item.aiVisible ? "AI 可见" : "对 AI 隐藏"}
                    description={
                      item.aiVisible ? "开启后随相关回合注入，关闭后不注入" : "当前对 AI 隐藏：不会注入任何 AI 上下文"
                    }
                    onChange={() => void collection.toggleAiVisible(item.id)}
                  />
                  <div className="mem-proposal-actions" style={{ marginTop: 0 }}>
                    {!editing ? (
                      <SfButton
                        variant="secondary"
                        size="sm"
                        data-testid="memory-edit-btn"
                        icon={<SfEditIcon size={16} />}
                        disabled={collection.memoryBusyId === item.id}
                        onClick={() => {
                          collection.beginMemoryEdit(item.id);
                          setEditError(null);
                        }}
                      >
                        编辑文字
                      </SfButton>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
          </article>
        )}

        <div className="mem-art-strip" data-testid="memory-art-strip">
          <ArtFrame
            src={UI_RESHAPE_ART_URLS.stillLife}
            alt="画本与植物静物水彩插画"
            className="mem-art-strip-frame"
            position="center 60%"
            eager
          />
          <div className="mem-art-stats">
            <div className="mem-art-stats-title">记忆可见性概览</div>
            <div className="mem-stat-cells">
              <div className="mem-stat-cell">
                <span className="mem-stat-num" data-testid="stat-ai-visible">{collection.aiVisibleCount}</span>
                <span className="mem-stat-cap">AI 可见</span>
              </div>
              <div className="mem-stat-cell">
                <span className="mem-stat-num" data-testid="stat-ai-hidden">{collection.activeCount - collection.aiVisibleCount}</span>
                <span className="mem-stat-cap">对 AI 隐藏</span>
              </div>
              <div className="mem-stat-cell">
                <span className="mem-stat-num" data-testid="stat-total">{collection.activeCount}</span>
                <span className="mem-stat-cap">全部记忆</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Right: proposals + star cluster gallery */}
      <div className="mem-memory-right" ref={rightRef} data-testid="memory-right-scroll">
        <section
          className="mem-section-card mem-proposal-section"
          data-testid="proposal-section"
          aria-label="待你确认的沉淀提案"
          ref={sectionRef}
          tabIndex={-1}
        >
          <div className="mem-section-head">
            <h3 className="mem-section-title">
              <span className="mem-toolbar-star"><SfSparkleIcon size={16} /></span>
              待你确认的沉淀提案
            </h3>
            <span className="mem-count-badge" data-testid="proposal-pending-count" title="待确认提案数">
              {collection.pendingCount}
            </span>
          </div>
          {leaving ? (
            <article
              className="mem-proposal-card mem-proposal-leaving"
              data-testid={`proposal-leaving-${leaving.proposal.id}`}
              aria-hidden="true"
              style={{
                top: leaving.top,
                left: leaving.left,
                width: leaving.width > 0 ? leaving.width : undefined,
              }}
            >
              <div className="mem-proposal-top">
                <span className="mem-proposal-meta">{leaving.proposal.sourceLabel}</span>
              </div>
              <div className="mem-proposal-title">{leaving.proposal.title}</div>
              <p className="mem-proposal-summary">{proposalExcerpt(leaving.proposal.summary)}</p>
            </article>
          ) : null}

          <div className="mem-proposal-list">
            {collection.proposalsLoading && collection.proposals.length === 0 ? (
              <div className="mem-inline-empty" data-testid="proposal-loading" role="status">
                正在读取待确认的提案…
              </div>
            ) : collection.proposalsError ? (
              <div className="mem-inline-empty" data-testid="proposals-error" role="alert">
                <span>提案暂时没有读出来：{collection.proposalsError}</span>
                <SfButton variant="secondary" size="sm" data-testid="proposals-retry" onClick={() => void collection.refresh()}>
                  重试
                </SfButton>
              </div>
            ) : collection.proposals.length === 0 ? (
              <div className="mem-inline-empty" data-testid="proposal-empty">
                目前没有等待确认的沉淀提案
              </div>
            ) : null}

            {collection.proposals.map((p) => {
              const evidenceOpen = expandedEvidence.includes(p.id);
              const busy = collection.proposalBusyId === p.id;
              if (p.status === "deferred") {
                return (
                  <article
                    key={p.id}
                    className="mem-proposal-card mem-proposal-deferred"
                    data-testid={`proposal-card-${p.id}`}
                    data-status="deferred"
                  >
                    <div className="mem-deferred-label">
                      <span>{p.snoozed ? "已搁置，可在稍后处理" : "尚未就绪，暂时不能收进记忆"}</span>
                      <span className="mem-deferred-title">· {p.title}</span>
                    </div>
                    {p.blockingReason ? <p className="mem-proposal-summary">{p.blockingReason}</p> : null}
                    <SfButton
                      variant="secondary"
                      size="sm"
                      data-testid={`proposal-undo-${p.id}`}
                      disabled={collection.proposalBusyId !== null}
                      onClick={() => void collection.undoProposal(p.id)}
                    >
                      {busy ? "处理中…" : "恢复待确认"}
                    </SfButton>
                  </article>
                );
              }

              return (
                <article
                  key={p.id}
                  className="mem-proposal-card"
                  data-testid={`proposal-card-${p.id}`}
                  data-status={p.status}
                  data-highlighted={flashProposalId === p.id ? "true" : "false"}
                  aria-label={p.title || "待确认提案"}
                >
                  <div className="mem-proposal-top">
                    <span className="mem-proposal-meta" title={p.sourceLabel}>
                      {p.sourceLabel}
                    </span>
                  </div>
                  <div className="mem-proposal-title">{p.title}</div>
                  {expandedFull.includes(p.id) ? (
                    <p className="mem-proposal-full" data-testid={`proposal-full-${p.id}`}>
                      {p.summary}
                    </p>
                  ) : (
                    <p className="mem-proposal-summary" data-testid={`proposal-summary-${p.id}`}>
                      {proposalExcerpt(p.summary)}
                    </p>
                  )}

                  <div className="mem-proposal-links">
                    <button
                      type="button"
                      className="mem-evidence-btn"
                      data-testid={`proposal-evidence-btn-${p.id}`}
                      aria-expanded={evidenceOpen}
                      onClick={() => {
                        if (evidenceOpen) {
                          setExpandedEvidence((prev) => prev.filter((x) => x !== p.id));
                        } else {
                          setExpandedEvidence((prev) => [...prev, p.id]);
                          void collection.loadProposalEvidence(p.id);
                        }
                      }}
                    >
                      {p.evidenceLoading
                        ? "正在读取依据原话…"
                        : p.evidenceCount !== undefined
                          ? `依据原话 ${p.evidenceCount} 段`
                          : "查看依据原话"}
                      {evidenceOpen ? <SfChevronUpIcon size={16} /> : <SfChevronDownIcon size={16} />}
                    </button>
                    {proposalExcerpt(p.summary) !== p.summary.replace(/\s+/g, " ").trim() || /[\r\n]/.test(p.summary) ? (
                      <button
                        type="button"
                        className="mem-expand-btn"
                        data-testid={`proposal-expand-${p.id}`}
                        aria-expanded={expandedFull.includes(p.id)}
                        onClick={() => {
                          setExpandedFull((prev) =>
                            prev.includes(p.id) ? prev.filter((x) => x !== p.id) : [...prev, p.id],
                          );
                        }}
                      >
                        {expandedFull.includes(p.id) ? "收起全文" : "展开全文"}
                      </button>
                    ) : null}
                  </div>
                  {evidenceOpen ? (
                    <div data-testid={`proposal-evidence-list-${p.id}`}>
                      {p.evidenceError ? (
                        <div className="mem-inline-error" role="alert">
                          {p.evidenceError}
                        </div>
                      ) : p.evidenceLoading ? (
                        <div className="mem-evidence-list">正在读取依据原话…</div>
                      ) : (p.evidenceQuotes ?? []).length > 0 ? (
                        <ul className="mem-evidence-list">
                          {p.evidenceQuotes.map((q, idx) => (
                            <li key={idx}>{q}</li>
                          ))}
                        </ul>
                      ) : (
                        <div className="mem-evidence-list">未检索到可展示的原话摘录</div>
                      )}
                    </div>
                  ) : null}

                  {editProposalId === p.id ? (
                    <div className="mem-edit-box">
                      <SfInput
                        data-testid={`proposal-edit-title-${p.id}`}
                        aria-label={`修改提案 ${p.title} 的标题`}
                        value={editProposalDraft?.title ?? p.title}
                        onChange={(e) => {
                          collection.setProposalDraft(p.id, { title: e.target.value });
                          if (proposalEditError) setProposalEditError(null);
                          if (collection.actionError) collection.clearActionError();
                        }}
                      />
                      <SfTextarea
                        className="mem-edit-textarea"
                        data-testid={`proposal-edit-textarea-${p.id}`}
                        aria-label={`修改提案 ${p.title} 的正文`}
                        value={editProposalDraft?.body ?? p.summary}
                        onChange={(e) => {
                          collection.setProposalDraft(p.id, { body: e.target.value });
                          if (proposalEditError) setProposalEditError(null);
                          if (collection.actionError) collection.clearActionError();
                        }}
                        rows={3}
                        maxAutoHeight={140}
                      />
                      {proposalEditError ? (
                        <div className="mem-inline-error" role="alert" data-testid={`proposal-edit-error-${p.id}`}>
                          {proposalEditError}
                        </div>
                      ) : null}
                      <div className="mem-proposal-actions">
                        <SfButton
                          variant="primary"
                          size="sm"
                          data-testid={`proposal-save-edit-${p.id}`}
                          disabled={collection.proposalBusyId !== null}
                          onClick={() => void handleSaveEditedProposal(p.id)}
                        >
                          {busy ? "处理中…" : "收下修改"}
                        </SfButton>
                        <SfButton
                          variant="ghost"
                          size="sm"
                          data-testid={`proposal-cancel-edit-${p.id}`}
                          disabled={collection.proposalBusyId !== null}
                          onClick={() => {
                            collection.cancelProposalEdit(p.id);
                            setProposalEditError(null);
                          }}
                        >
                          取消
                        </SfButton>
                      </div>
                    </div>
                  ) : (
                    <div className="mem-proposal-actions">
                      <SfButton
                        variant="primary"
                        size="sm"
                        data-testid={`proposal-accept-${p.id}`}
                        disabled={busy}
                        aria-disabled={collection.proposalBusyId !== null ? true : undefined}
                        onClick={() => {
                          if (collection.proposalBusyId !== null && collection.proposalBusyId !== p.id) return;
                          void handleAccept(p.id);
                        }}
                      >
                        {busy ? "处理中…" : "收进记忆"}
                      </SfButton>
                      <SfButton
                        variant="secondary"
                        size="sm"
                        data-testid={`proposal-edit-${p.id}`}
                        disabled={collection.proposalBusyId !== null}
                        onClick={() => {
                          collection.beginProposalEdit(p.id);
                          setProposalEditError(null);
                        }}
                      >
                        改一句再收
                      </SfButton>
                      <SfButton
                        variant="ghost"
                        size="sm"
                        data-testid={`proposal-defer-${p.id}`}
                        disabled={collection.proposalBusyId !== null}
                        onClick={() => void collection.deferProposal(p.id)}
                      >
                        先不收
                      </SfButton>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>

        <section className="mem-section-card mem-cluster-section" data-testid="memory-cluster" aria-label="记忆星簇索引">
          <div className="mem-section-head">
            <h3 className="mem-section-title">
              <StarGlyph size={16} />
              记忆星簇索引
            </h3>
            <span className="mem-tag-meta">
              共{" "}
              <strong data-testid="memory-count-badge" style={{ color: "var(--sf-accent)" }}>
                {collection.activeCount}
              </strong>{" "}
              条记忆
            </span>
          </div>
          {collection.memoriesTruncated ? (
            <div className="mem-tools-muted" data-testid="memory-cap-note" role="status">
              当前仅加载最新 200 条记忆，更早的记忆暂未显示。
            </div>
          ) : null}

          <div className="mem-cluster-toolbar">
            <div className="mem-chip-row" role="group" aria-label="按分类筛选记忆">
              {collection.categories.map((cat) => {
                const active = collection.category === cat;
                const slug = memoryCategorySlug(cat);
                return (
                  <button
                    key={cat}
                    type="button"
                    className="mem-chip"
                    data-testid={`memory-cat-${slug}`}
                    aria-pressed={active}
                    data-active={active ? "true" : "false"}
                    onClick={() => collection.setCategory(cat)}
                  >
                    {cat !== "全部" ? <span className="mem-chip-cat-dot" style={{ background: dotColor(cat) }} /> : null}
                    {cat}
                  </button>
                );
              })}
            </div>
            <SfInput
              className="mem-cluster-search"
              data-testid="memory-search-input"
              aria-label="搜索记忆"
              placeholder="搜索记忆"
              value={collection.query}
              onChange={(e) => collection.setQuery(e.target.value)}
            />
          </div>

          <div className="mem-cluster-grid">
            {collection.filteredMemories.length === 0 ? (
              <div className="mem-inline-empty" style={{ gridColumn: "1 / -1" }} data-testid="memory-cluster-empty">
                <span>
                  {collection.activeCount === 0
                    ? "这里还没有记忆，等第一条沉淀收进来后会出现在这里。"
                    : "没有符合当前筛选的记忆"}
                </span>
                {collection.activeCount > 0 ? (
                  <SfButton
                    variant="secondary"
                    size="sm"
                    data-testid="memory-clear-filter"
                    onClick={() => {
                      collection.setCategory("全部");
                      collection.setQuery("");
                    }}
                  >
                    清除筛选
                  </SfButton>
                ) : null}
              </div>
            ) : (
              collection.filteredMemories.map((m: MemoryItem) => (
                <button
                  key={m.id}
                  type="button"
                  className="mem-tag-card"
                  data-testid={`memory-tag-${m.id}`}
                  data-selected={m.id === item?.id ? "true" : "false"}
                  aria-pressed={m.id === item?.id}
                  onClick={() => handleSelectTag(m.id)}
                >
                  <span className="mem-tag-title-row">
                    <StarGlyph size={16} className="mem-tag-star" />
                    <span className="mem-tag-title">{m.title}</span>
                  </span>
                  <span className="mem-tag-meta">
                    <span className="mem-chip-cat-dot" style={{ background: dotColor(m.category) }} />
                    {m.category}
                    {!m.aiVisible ? " · 已隐藏" : ""}
                  </span>
                </button>
              ))
            )}
          </div>
        </section>
      </div>

      <InspectionPanel
        open={contextOpen && item !== null}
        onClose={() => setContextOpen(false)}
        title="当时的上下文"
        subtitle={contextData?.sessionName || item?.sessionName || selectedTitle}
        tabs={[
          { id: "quote-context", label: "前后原话" },
          { id: "origin-info", label: "来源说明" },
        ]}
        activeTab={contextTab}
        onTabChange={(id) => setContextTab(id === "origin-info" ? "origin-info" : "quote-context")}
        footer={
          contextData?.sessionId && openSession ? (
            <div style={{ width: "100%" }}>
              <SfButton
                variant="secondary"
                size="sm"
                data-testid="memory-open-session"
                icon={<SfArrowRightIcon size={16} />}
                onClick={() => openSession(contextData.sessionId)}
              >
                打开来源会话
              </SfButton>
            </div>
          ) : undefined
        }
      >
        {contextTab === "quote-context" ? (
          contextLoading ? (
            <div className="mem-origin-card" data-testid="memory-context-loading" role="status">
              正在读取来源原话与前后对话…
            </div>
          ) : contextError ? (
            <div className="mem-inline-error" role="alert" data-testid="memory-context-error">
              <span>{contextError}</span>
              <SfButton variant="secondary" size="sm" onClick={() => item && void loadContext(item.id)}>
                重试
              </SfButton>
            </div>
          ) : (
            <>
              <div className="mem-ctx-session">
                来源会话：{contextData?.sessionName || "来源记录"} · 前后各 2 段原话
              </div>
              {contextData && (contextData.quotes.length > 0 || contextData.before.length > 0 || contextData.after.length > 0) ? (
                <div className="mem-timeline" data-testid="memory-context-timeline">
                  {contextData.before.map((c, i) => (
                    <TimelineRow key={`b-${i}`} item={c} />
                  ))}
                  {contextData.quotes.map((q, i) => (
                    <TimelineRow key={`q-${i}`} item={q} current={i === 0} />
                  ))}
                  {contextData.after.map((c, i) => (
                    <TimelineRow key={`a-${i}`} item={c} />
                  ))}
                </div>
              ) : (
                <div className="mem-origin-card" data-testid="memory-context-empty">
                  暂未检索到与这条记忆直接对应的逐字原话记录。
                </div>
              )}
            </>
          )
        ) : (
          <>
            <div className="mem-panel-subhead">这条记忆的来路</div>
            <div className="mem-origin-card" data-testid="memory-origin-card">
              {item?.originLabel ?? ""}
              {contextData
                ? contextData.quotes.length > 0
                  ? ` · 来自「${contextData.sessionName || "来源会话"}」`
                  : " · 未检索到逐字原话记录"
                : ""}
            </div>
            <div className="mem-ctx-session">
              当前状态：{item?.aiVisible ? "AI 可见（可注入上下文）" : "对 AI 隐藏（不注入上下文）"} · 分类：
              {item?.category ?? ""}
            </div>
          </>
        )}
      </InspectionPanel>
    </div>
  );
}
