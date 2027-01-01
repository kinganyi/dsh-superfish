/**
 * 「超级肥鱼 · 经验学习」一级页签（`src/client/home/learning/LearningHome.tsx`）。
 *
 * 原「后台批次」升级为平级页签：默认「学习批次」= 原 AnalysisLab 全量能力（语料初筛/精练/
 * 记忆整理、自动运行、任务与回填），子功能「成长记录」= 原进化档案（已采纳/修订/反例统计 +
 * 反馈信号分页与来源）。只挂当前激活的一个 EvolutionPage 实例，避免隐藏实例重复轮询与抢键。
 */
import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { ProvenanceDrawer } from "../../components/ProvenanceDrawer.tsx";
import { isImeComposing } from "../../utils/keyboard.ts";
import { EvolutionLiveSubview } from "../../pages/evolution/liveSubViews.tsx";

export type LearningView = "batches" | "records";

export interface LearningHomeProps {
  readonly isActive: boolean;
  readonly view: LearningView;
  readonly onViewChange: (view: LearningView) => void;
  readonly requestedGroupKind?: string | null;
  readonly groupKindSeq?: number | null;
  readonly recordSignalId?: string | null;
  readonly onOpenEvolution?: () => void;
}

const LEARNING_TABS: readonly { readonly id: LearningView; readonly label: string; readonly hint: string }[] = [
  { id: "batches", label: "学习批次", hint: "语料初筛、精练与记忆整理的真实批次" },
  { id: "records", label: "成长记录", hint: "已采纳、修订、反例与反馈溯源" },
];

export function LearningHome(props: LearningHomeProps): ReactElement {
  const { isActive, view, onViewChange } = props;
  const [provTarget, setProvTarget] = useState<{ readonly kind: string; readonly id: string } | null>(null);
  const [recordSignalId, setRecordSignalId] = useState<string | null>(props.recordSignalId ?? null);
  const tabListRef = useRef<HTMLDivElement | null>(null);

  const onTabListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposing(event)) return;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const list = tabListRef.current;
    if (!list) return;
    const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const from = tabs.indexOf(event.target as HTMLButtonElement);
    if (from < 0) return;
    const step = event.key === "ArrowLeft" ? -1 : 1;
    const index = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
      : (from + step + tabs.length) % tabs.length;
    event.preventDefault();
    tabs[index]?.focus();
    const next = LEARNING_TABS[index];
    if (next) onViewChange(next.id);
  };

  const navigate = useCallback(
    (target: "triage" | "engine" | "records", signalId?: string): void => {
      if (target === "triage") {
        props.onOpenEvolution?.();
        return;
      }
      props.onViewChange(target === "engine" ? "batches" : "records");
      if (target === "records" && signalId) setRecordSignalId(signalId);
    },
    [props.onOpenEvolution, props.onViewChange],
  );

  return (
    <div className="she-learning-panel" data-testid="she-learning-home" data-learning-view={view}>
      <div className="she-learning-tabs" role="tablist" aria-label="经验学习子功能" onKeyDown={onTabListKeyDown} ref={tabListRef}>
        {LEARNING_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`sf-growth-tab-${tab.id}`}
            className="she-learning-tab"
            aria-selected={view === tab.id}
            aria-controls={`sf-growth-panel-${tab.id}`}
            tabIndex={view === tab.id ? 0 : -1}
            data-testid={`sf-growth-tab-${tab.id}`}
            title={tab.hint}
            onClick={() => onViewChange(tab.id)}
          >
            {tab.label}
          </button>
        ))}
        <span className="she-learning-note">批次与记录都来自她的真实运行数据</span>
      </div>

      {view === "batches" ? (
        <div
          id="sf-growth-panel-batches"
          role="tabpanel"
          aria-labelledby="sf-growth-tab-batches"
          className="she-learning-view"
          data-testid="sf-growth-panel-batches"
        >
          <EvolutionLiveSubview
            section="engine"
            isActive={isActive && view === "batches"}
            hasOpenOverlay={provTarget !== null}
            onInspectProvenance={(kind, id) => setProvTarget({ kind, id })}
            onNavigate={navigate}
            requestedGroupKind={props.requestedGroupKind ?? null}
            groupKindSeq={props.groupKindSeq ?? null}
          />
        </div>
      ) : (
        <div
          id="sf-growth-panel-records"
          role="tabpanel"
          aria-labelledby="sf-growth-tab-records"
          className="she-learning-view"
          data-testid="sf-growth-panel-records"
        >
          <EvolutionLiveSubview
            section="records"
            isActive={isActive && view === "records"}
            hasOpenOverlay={provTarget !== null}
            onInspectProvenance={(kind, id) => setProvTarget({ kind, id })}
            onNavigate={navigate}
            recordSignalId={recordSignalId ?? props.recordSignalId ?? null}
          />
        </div>
      )}

      <ProvenanceDrawer
        target={provTarget}
        onNavigate={(kind, id) => setProvTarget({ kind, id })}
        onClose={() => setProvTarget(null)}
      />
    </div>
  );
}
