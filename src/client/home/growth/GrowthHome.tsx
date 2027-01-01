/**
 * 「超级肥鱼 · 她的成长」外层容器（`src/client/home/growth/GrowthHome.tsx`）。
 *
 * 内部只有一层 4 枚契约 09 原名子签（数组 `.map` 驱动，键盘左右可切）：
 * 成长舞台（默认）｜经验分诊｜后台批次｜成长记录；右侧常驻「+ 新建经验」（真实
 * `POST /evolution/proposals`，单层 `SfDialog` 表单）。
 * 原 `EvolutionPage` 的三块真实能力通过 `EvolutionLiveSubview` 无页签嵌入：
 * 经验分诊 = 原 triage 工作台，后台批次 = AnalysisLab（`corpus_triage` 第一分组主位），
 * 成长记录 = 原进化档案内容（metrics + brewing + 反馈分页）。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import type { DecisionProposalDto, EvolutionInboxDto } from "../../api.ts";
import { ProvenanceDrawer } from "../../components/ProvenanceDrawer.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { SfInput, SfTextarea } from "../../components/ui/index.ts";
import { SfPlusIcon } from "../../components/ui/icons.ts";
import { useSwrSuperfish } from "../../hooks/useSwrSuperfish.ts";
import { isImeComposing } from "../../utils/keyboard.ts";
import { EvolutionLiveSubview, type EvolutionLiveSection } from "../../pages/evolution/liveSubViews.tsx";
import { GrowthStage, type GrowthStageFocus } from "./GrowthStage.tsx";
import { createProposal } from "./growthApi.ts";
import { GROWTH_STYLES } from "./growthStyles.ts";

export type GrowthView = "stage" | "triage" | "batches" | "records";

export interface GrowthHomeProps {
  readonly isActive: boolean;
  readonly view: GrowthView;
  readonly onViewChange: (view: GrowthView) => void;
  /** Deep-link proposal target (legacy props or navTarget) forwarded to the growth stage. */
  readonly focus?: GrowthStageFocus | null;
  readonly onFocusResult?: (seq: number, found: boolean) => void;
  /** Analysis deep link: highlight the real source group once (e.g. corpus_triage). */
  readonly requestedGroupKind?: string | null;
  readonly groupKindSeq?: number | null;
  /** Deep-link bookmark for the records view. */
  readonly recordSignalId?: string | null;
}

type ComposeKind = DecisionProposalDto["kind"];

const COMPOSE_KINDS: readonly { readonly id: ComposeKind; readonly label: string }[] = [
  { id: "rule", label: "经验规则" },
  { id: "lesson", label: "工作经验" },
  { id: "procedure", label: "工作流程" },
  { id: "preference", label: "偏好习惯" },
];

interface GrowthTabDef {
  readonly id: GrowthView;
  readonly label: string;
}

const GROWTH_TABS: readonly GrowthTabDef[] = [
  { id: "stage", label: "成长舞台" },
  { id: "triage", label: "经验分诊" },
  { id: "batches", label: "后台批次" },
  { id: "records", label: "成长记录" },
];

function liveBatchCount(inbox: EvolutionInboxDto | null): number {
  const batches = inbox?.analysisOverview?.recentBatches ?? [];
  return batches.filter((batch) => batch.status === "running" || batch.status === "queued").length;
}

/** Inbox arrays are SQL windowed (ready LIMIT 60 / brewing LIMIT 40 / approvals LIMIT 30): never show a truncated number as exact. */
function windowedCount(count: number, cap: number): number | string {
  return count >= cap ? `${cap}+` : count;
}

export function GrowthHome(props: GrowthHomeProps): ReactElement {
  const { isActive, view, onViewChange } = props;

  const inboxQuery = useSwrSuperfish<EvolutionInboxDto>("/evolution/inbox", {
    enabled: isActive,
    staleTimeMs: 10_000,
    timeoutMs: 12_000,
  });
  const inbox = inboxQuery.data;
  const refreshInbox = useCallback(async (): Promise<void> => {
    await inboxQuery.refresh();
  }, [inboxQuery.refresh]);

  const [createNotice, setCreateNotice] = useState<string | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const [newKind, setNewKind] = useState<ComposeKind>("lesson");
  const [newScope, setNewScope] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [provTarget, setProvTarget] = useState<{ readonly kind: string; readonly id: string } | null>(null);
  const [embeddedRecordSignalId, setEmbeddedRecordSignalId] = useState<string | null>(null);
  // Keep-alive: once a sub-tab has been visited its real Evolution subview stays mounted (hidden)
  // so inline edit drafts (「改一句」/admission note) and scroll positions survive switching.
  const [visited, setVisited] = useState<ReadonlySet<GrowthView>>(() => new Set<GrowthView>([view]));
  useEffect(() => {
    setVisited((prev) => (prev.has(view) ? prev : new Set<GrowthView>([...prev, view])));
  }, [view]);

  // A new deep-link record bookmark replaces the embedded one (e.g. from triage "查看来源").
  useEffect(() => {
    if (props.recordSignalId) setEmbeddedRecordSignalId(null);
  }, [props.recordSignalId]);

  const readyCount = Array.isArray(inbox?.ready) ? inbox.ready.length : 0;
  const approvalCount = Array.isArray(inbox?.highRiskApprovals) ? inbox.highRiskApprovals.length : 0;
  const tabs = useMemo(
    () =>
      GROWTH_TABS.map((tab) => {
        if (tab.id === "stage") return { ...tab, count: inbox ? windowedCount(readyCount, 60) : undefined };
        if (tab.id === "triage") {
          const total = readyCount + approvalCount;
          return {
            ...tab,
            count: inbox ? (readyCount >= 60 || approvalCount >= 30 ? `${total}+` : total) : undefined,
          };
        }
        if (tab.id === "batches") return { ...tab, count: inbox ? liveBatchCount(inbox) : undefined };
        return { ...tab, count: undefined as number | string | undefined };
      }),
    [approvalCount, inbox, readyCount],
  );

  const selectView = useCallback(
    (next: GrowthView): void => {
      if (next !== view) setCreateNotice(null);
      onViewChange(next);
    },
    [onViewChange, view],
  );

  const onTabListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposing(event)) return;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tabEls = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const from = tabEls.indexOf(event.target as HTMLButtonElement);
    if (from < 0) return;
    const step = event.key === "ArrowLeft" ? -1 : 1;
    const index = event.key === "Home" ? 0 : event.key === "End" ? tabEls.length - 1
      : (from + step + tabEls.length) % tabEls.length;
    event.preventDefault();
    tabEls[index]?.focus();
    const nextTab = tabs[index];
    if (nextTab) selectView(nextTab.id);
  };

  const openComposer = (): void => {
    setCreateError(null);
    setCreateNotice(null);
    setNewKind("lesson");
    setNewScope("");
    setNewTitle("");
    setNewBody("");
    setComposeOpen(true);
  };

  const submitCreate = async (): Promise<void> => {
    const title = newTitle.trim();
    const body = newBody.trim();
    if (creating) return;
    if (!title || !body) {
      setCreateError("请填写经验标题和正文。");
      return;
    }
    setCreating(true);
    setCreateError(null);
    const res = await createProposal({ kind: newKind, title, body, scopeId: newScope });
    setCreating(false);
    if (!res.ok) {
      setCreateError(res.message || "提交失败，请稍后重试");
      return;
    }
    setComposeOpen(false);
    setNewTitle("");
    setNewBody("");
    setNewScope("");
    const ready = res.data?.readyState === "ready";
    setCreateNotice(
      ready
        ? "已提交经验，已通过预检并进入成长舞台，等你拍板"
        : "已提交经验，等待整理确认",
    );
    await inboxQuery.refresh();
  };

  const navigateEmbedded = useCallback(
    (target: EvolutionLiveSection, signalId?: string): void => {
      if (target === "records") {
        if (signalId) setEmbeddedRecordSignalId(signalId);
        selectView("records");
      } else if (target === "engine") {
        selectView("batches");
      } else {
        selectView("triage");
      }
    },
    [selectView],
  );

  const effectiveRecordSignalId = embeddedRecordSignalId ?? props.recordSignalId ?? null;
  const inboxError = inboxQuery.error;
  const liveStageActive = isActive && view === "stage";

  return (
    <div className="sf-growth growth-root" data-testid="sf-growth-home" data-growth-view={view}>
      <style>{GROWTH_STYLES}</style>

      <div className="growth-header">
        <div className="growth-subtabs" role="tablist" aria-label="她的成长子页" onKeyDown={onTabListKeyDown}>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`sf-growth-tab-${tab.id}`}
              className="growth-subtab"
              aria-selected={view === tab.id}
              aria-controls={`sf-growth-panel-${tab.id}`}
              tabIndex={view === tab.id ? 0 : -1}
              data-testid={`sf-growth-tab-${tab.id}`}
              onClick={() => selectView(tab.id)}
            >
              {tab.label}
              {tab.count !== undefined ? (
                <span className="growth-subtab-count" data-testid={`sf-growth-tab-count-${tab.id}`}>
                  {tab.count}
                </span>
              ) : null}
            </button>
          ))}
        </div>
        <div className="growth-header-actions">
          {createNotice ? (
            <span className="growth-create-notice" role="status" data-testid="sf-growth-create-notice">
              {createNotice}
            </span>
          ) : null}
          <button
            type="button"
            className="growth-btn growth-btn-primary"
            data-testid="sf-growth-new-experience"
            onClick={openComposer}
          >
            <SfPlusIcon size={16} />
            新建经验
          </button>
        </div>
      </div>

      <div
        id="sf-growth-panel-stage"
        role="tabpanel"
        aria-labelledby="sf-growth-tab-stage"
        className="growth-panel"
        data-testid="sf-growth-panel-stage"
        hidden={view !== "stage"}
      >
        <GrowthStage
          isActive={liveStageActive}
          inbox={inbox}
          inboxError={inboxError}
          inboxLoading={inboxQuery.isLoading}
          inboxValidating={inboxQuery.isValidating}
          refreshInbox={refreshInbox}
          focus={props.focus ?? null}
          onFocusResult={props.onFocusResult}
          onOpenBatches={() => selectView("batches")}
        />
      </div>

      {visited.has("triage") ? (
        <div
          id="sf-growth-panel-triage"
          role="tabpanel"
          aria-labelledby="sf-growth-tab-triage"
          className="growth-panel growth-panel-embedded"
          data-testid="sf-growth-panel-triage"
          hidden={view !== "triage"}
        >
          <EvolutionLiveSubview
            section="triage"
            isActive={isActive && view === "triage"}
            hasOpenOverlay={view === "triage" && (composeOpen || provTarget !== null)}
            onInspectProvenance={(kind, id) => setProvTarget({ kind, id })}
            onOverviewChanged={() => void inboxQuery.refresh()}
            onNavigate={navigateEmbedded}
          />
        </div>
      ) : null}

      {visited.has("batches") ? (
        <div
          id="sf-growth-panel-batches"
          role="tabpanel"
          aria-labelledby="sf-growth-tab-batches"
          className="growth-panel growth-panel-embedded"
          data-testid="sf-growth-panel-batches"
          hidden={view !== "batches"}
        >
          <EvolutionLiveSubview
            section="engine"
            isActive={isActive && view === "batches"}
            hasOpenOverlay={view === "batches" && (composeOpen || provTarget !== null)}
            onInspectProvenance={(kind, id) => setProvTarget({ kind, id })}
            onOverviewChanged={() => void inboxQuery.refresh()}
            requestedGroupKind={props.requestedGroupKind ?? null}
            groupKindSeq={props.groupKindSeq ?? null}
            onNavigate={navigateEmbedded}
          />
        </div>
      ) : null}

      {visited.has("records") ? (
        <div
          id="sf-growth-panel-records"
          role="tabpanel"
          aria-labelledby="sf-growth-tab-records"
          className="growth-panel growth-panel-embedded"
          data-testid="sf-growth-panel-records"
          hidden={view !== "records"}
        >
          <EvolutionLiveSubview
            section="records"
            isActive={isActive && view === "records"}
            hasOpenOverlay={view === "records" && (composeOpen || provTarget !== null)}
            onInspectProvenance={(kind, id) => setProvTarget({ kind, id })}
            onOverviewChanged={() => void inboxQuery.refresh()}
            recordSignalId={effectiveRecordSignalId}
            onNavigate={navigateEmbedded}
          />
        </div>
      ) : null}

      <SfDialog
        open={composeOpen}
        onClose={() => {
          if (!creating) setComposeOpen(false);
        }}
        title="新建经验"
        subtitle="写下来的是你的经验判断；提交后先自动检查，通过后进成长舞台等你拍板。"
        width={620}
        layoutKind="editor"
        dismissOnBackdrop={false}
        panelClassName="sf-growth"
        data-testid="sf-growth-compose-dialog"
        footer={
          <div className="growth-dialog-foot">
            <button
              type="button"
              className="growth-btn"
              disabled={creating}
              onClick={() => {
                if (!creating) setComposeOpen(false);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="growth-btn growth-btn-primary"
              data-testid="sf-growth-compose-submit"
              disabled={creating || !newTitle.trim() || !newBody.trim()}
              onClick={() => void submitCreate()}
            >
              {creating ? "提交中…" : "提交"}
            </button>
          </div>
        }
      >
        <div className="growth-compose">
          <strong className="growth-compose-label">经验类型</strong>
          <div className="growth-kinds" role="group" aria-label="经验类型">
            {COMPOSE_KINDS.map((kind) => (
              <button
                key={kind.id}
                type="button"
                className="growth-kind-btn"
                aria-pressed={newKind === kind.id}
                disabled={creating}
                onClick={() => setNewKind(kind.id)}
              >
                {kind.label}
              </button>
            ))}
          </div>
          <label className="growth-field">
            <span>适用领域（选填）</span>
            <SfInput
              value={newScope}
              onChange={(event) => setNewScope(event.target.value)}
              placeholder="不填则归入通用经验"
              disabled={creating}
              data-testid="sf-growth-compose-scope"
            />
          </label>
          <label className="growth-field">
            <span>标题</span>
            <SfInput
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
              placeholder="用一句话概括这条经验"
              disabled={creating}
              data-testid="sf-growth-compose-title"
            />
          </label>
          <label className="growth-field">
            <span>正文</span>
            <SfTextarea
              rows={5}
              maxAutoHeight={220}
              value={newBody}
              onChange={(event) => setNewBody(event.target.value)}
              placeholder="写清适用场景、判断依据与边界。"
              disabled={creating}
              data-testid="sf-growth-compose-body"
            />
          </label>
          {createError ? (
            <p className="growth-alert" role="alert" data-testid="sf-growth-compose-error">
              {createError}
            </p>
          ) : null}
        </div>
      </SfDialog>

      <ProvenanceDrawer
        target={provTarget}
        onNavigate={(kind, id) => setProvTarget({ kind, id })}
        onClose={() => setProvTarget(null)}
      />
    </div>
  );
}
