/**
 * 「超级肥鱼」一级入口页（`src/client/home/SheHomePage.tsx`）。
 *
 * 三枚平级页签（owner IN-2026-12-31-010 §7）：
 * - 「日常总控」（默认）：真实对话主区 + 等比同框、无跳变的立绘视频舞台；不再放审批列表；
 * - 「她的进化」：分诊布局为主合并成长舞台与经验分诊的唯一审批台；
 * - 「经验学习」：原「后台批次」升级为平级页签，含子功能「学习批次 / 成长记录」。
 *
 * 深链兼容：
 * - 旧 `requestedProposalId` + `proposalNavSeq` → 「她的进化」并精确选中该提案；
 * - `navTarget.proposalId` / 空 proposalId 同上（空串不报未找到）；
 * - `navTarget.groupKind` / `growthView:"batches"` / `learningView:"batches"` / 旧 `analysisNav`
 *   → 「经验学习 → 学习批次」定位分组；
 * - `growthView:"records"` / `learningView:"records"` → 「经验学习 → 成长记录」；
 * - `navTarget.subTab:"home"` + `focus:"chat"` → 日常并聚焦输入框（原深链保留）；
 * - 旧 `focus:"inbox"`（日常待办高亮）已无待办卡 → 重定向到「她的进化」默认队列，并回报已处理；
 * - 同 seq 只消费一次；清空 / 同 seq 重渲染不把用户从已选页签弹回。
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
import { isImeComposing } from "../utils/keyboard.ts";
import { DailyHome } from "./DailyHome.tsx";
import { EvolutionHome } from "./evolution/EvolutionHome.tsx";
import { LearningHome, type LearningView } from "./learning/LearningHome.tsx";
import { SHE_HOME_CSS } from "./homeStyles.ts";
import { GrowthTabIcon, HomeTabIcon, LearningTabIcon } from "./homeIcons.tsx";
import { HOME_COPY } from "./homeModel.ts";

export type SheHomeTab = "home" | "evolution" | "learning";

/** 壳层统一深链目标（兼容旧输入的新版载荷）。 */
export interface HomeNavTarget {
  /** `growth` 为旧页签名，仍兼容；新代码请用 `evolution` / `learning`。 */
  readonly subTab?: "home" | "growth" | "evolution" | "learning";
  /** @deprecated 旧四子签；stage/triage → 她的进化，batches/records → 经验学习对应子功能。 */
  readonly growthView?: "stage" | "triage" | "batches" | "records";
  /** 经验学习内部子功能。 */
  readonly learningView?: "batches" | "records";
  readonly proposalId?: string;
  /** analysis 深链分组（如 `corpus_triage`）。 */
  readonly groupKind?: string;
  readonly focus?: "inbox" | "chat";
  readonly seq: number;
}

export interface SheHomePageProps {
  /** 壳保持挂载时传 false：暂停视频播放、后台轮询与深链外的请求。 */
  readonly isActive?: boolean;
  /** 打开真实会话（参数可为 sessionUid 或宿主 sessionId；Promise 时等待 resolve 才显示已打开）。 */
  readonly openSession?: (sessionIdOrUid?: string) => void | Promise<unknown>;
  /** 旧命名兼容。 */
  readonly onOpenSession?: (sessionUid?: string) => void | Promise<unknown>;
  readonly onOpenSettings?: () => void;
  /** 旧 P0 深链：提案 id + 递增序号。 */
  readonly requestedProposalId?: string | null;
  readonly proposalNavSeq?: number;
  readonly onProposalNavResult?: (seq: number, found: boolean) => void;
  /** 统一深链目标。 */
  readonly navTarget?: HomeNavTarget | null;
  readonly onNavTargetHandled?: (seq: number) => void;
  /** 契约 16.1 兼容：analysis 深链（切「经验学习 → 学习批次」定位）。 */
  readonly analysisNav?: { readonly groupKind?: string; readonly seq: number } | null;
}

interface ProposalFocusRequest {
  readonly proposalId: string;
  readonly seq: number;
}

interface HomeFocusRequest {
  readonly target: "inbox" | "chat";
  readonly seq: number;
}

const TAB_ORDER: readonly SheHomeTab[] = ["home", "evolution", "learning"];

export function SheHomePage(props: SheHomePageProps): ReactElement {
  const pageActive: boolean = props.isActive !== false;
  const requestedProposalId = (props.requestedProposalId ?? "").trim();

  const [tab, setTab] = useState<SheHomeTab>(() => (requestedProposalId ? "evolution" : "home"));
  const [learningView, setLearningView] = useState<LearningView>("batches");
  const [focusProposal, setFocusProposal] = useState<ProposalFocusRequest | null>(null);
  const [homeFocus, setHomeFocus] = useState<HomeFocusRequest | null>(null);
  const [analysisGroupKind, setAnalysisGroupKind] = useState<string | null>(null);
  const [analysisSeq, setAnalysisSeq] = useState<number | null>(null);

  /** 本地动作使用负数序号，天然与壳层深链 seq 区分，也不触发 `onProposalNavResult`。 */
  const localSeqRef = useRef(0);
  const nextLocalSeq = (): number => {
    localSeqRef.current -= 1;
    return localSeqRef.current;
  };

  const legacyAppliedKeyRef = useRef<string | null>(null);
  const lastNavSeqRef = useRef<number | null>(null);
  const lastAnalysisSeqRef = useRef<number | null>(null);

  const openSessionFn = useMemo(() => {
    if (typeof props.openSession === "function") return props.openSession;
    const legacy = props.onOpenSession;
    if (typeof legacy === "function") return (id?: string) => legacy(id);
    return undefined;
  }, [props.openSession, props.onOpenSession]);

  /** 旧 P0 深链（requestedProposalId + proposalNavSeq）：只消费一次；清空只复位消费标记。 */
  useEffect(() => {
    if (!requestedProposalId) {
      legacyAppliedKeyRef.current = null;
      return;
    }
    const seqPart = typeof props.proposalNavSeq === "number" ? String(props.proposalNavSeq) : "local";
    const key = `${requestedProposalId}#${seqPart}`;
    if (legacyAppliedKeyRef.current === key) return;
    legacyAppliedKeyRef.current = key;
    const seq = typeof props.proposalNavSeq === "number" ? props.proposalNavSeq : nextLocalSeq();
    setTab("evolution");
    setFocusProposal({ proposalId: requestedProposalId, seq });
  }, [props.proposalNavSeq, requestedProposalId]);

  /** 统一 `navTarget` 深链：同 seq 只消费一次；清空/同 seq 重渲染不弹回。 */
  useEffect(() => {
    const nav = props.navTarget;
    if (!nav) return;
    if (lastNavSeqRef.current === nav.seq) return;
    lastNavSeqRef.current = nav.seq;
    const handled = (): void => {
      props.onNavTargetHandled?.(nav.seq);
    };

    const rawProposalId = (nav as { readonly proposalId?: unknown }).proposalId;
    const proposalId = typeof rawProposalId === "string" ? rawProposalId.trim() : "";
    // 非具体提案深链（空 proposalId / focus inbox / 切子页等）同时清掉旧 focusProposal，避免旧定位目标与提示残留。
    if (!proposalId) setFocusProposal(null);
    const hasExplicitView = nav.subTab !== undefined
      || nav.growthView !== undefined
      || nav.learningView !== undefined
      || nav.groupKind !== undefined
      || nav.focus !== undefined;

    if (proposalId) {
      setTab("evolution");
      setFocusProposal({ proposalId, seq: nav.seq });
      handled();
      return;
    }
    // 空 proposalId（或完全没有任何目标字段）→ 她的进化默认队列：不设 focus、不报「未找到」。
    if (rawProposalId === "" || ((rawProposalId === undefined || rawProposalId === null) && !hasExplicitView)) {
      setTab("evolution");
      handled();
      return;
    }
    if (nav.groupKind !== undefined || nav.growthView === "batches" || nav.learningView === "batches") {
      setTab("learning");
      setLearningView("batches");
      if (nav.groupKind !== undefined) {
        setAnalysisGroupKind(nav.groupKind);
        setAnalysisSeq(nextLocalSeq());
      }
      handled();
      return;
    }
    if (nav.growthView === "records" || nav.learningView === "records") {
      setTab("learning");
      setLearningView("records");
      handled();
      return;
    }
    // 旧成长舞台 / 经验分诊两个名字已合并为「她的进化」。
    if (nav.growthView === "stage" || nav.growthView === "triage") {
      setTab("evolution");
      handled();
      return;
    }
    // 日常已移除审批列表：旧「待办高亮」深链改落「她的进化」，不报未找到。
    if (nav.focus === "inbox") {
      setTab("evolution");
      handled();
      return;
    }
    if (nav.subTab === "home" || (nav.subTab === undefined && nav.focus === "chat")) {
      setTab("home");
      if (nav.focus === "chat") setHomeFocus({ target: "chat", seq: nextLocalSeq() });
      handled();
      return;
    }
    if (nav.subTab === "learning") {
      setTab("learning");
      if (nav.learningView) setLearningView(nav.learningView);
      handled();
      return;
    }
    if (nav.subTab === "growth" || nav.subTab === "evolution" || nav.growthView !== undefined) {
      setTab("evolution");
      handled();
      return;
    }
    // 未知/空目标：只回报已处理，防止壳层重复排队。
    handled();
  }, [props.navTarget, props.onNavTargetHandled]);

  /** `analysisNav` 兼容 prop：切「经验学习 → 学习批次」，同 seq 只消费一次，不弹窗不 POST。 */
  useEffect(() => {
    const nav = props.analysisNav;
    if (!nav || typeof nav.seq !== "number") return;
    if (lastAnalysisSeqRef.current === nav.seq) return;
    lastAnalysisSeqRef.current = nav.seq;
    setTab("learning");
    setLearningView("batches");
    if (typeof nav.groupKind === "string" && nav.groupKind) {
      setAnalysisGroupKind(nav.groupKind);
      setAnalysisSeq(nextLocalSeq());
    }
  }, [props.analysisNav]);

  const handleFocusResult = useCallback(
    (seq: number, found: boolean): void => {
      if (seq < 0) return; // 页内本地动作不冒壳层深链回调
      props.onProposalNavResult?.(seq, found);
    },
    [props.onProposalNavResult],
  );

  const selectTab = useCallback((next: SheHomeTab): void => {
    setTab(next);
  }, []);

  const openLearning = useCallback((view: LearningView): void => {
    setLearningView(view);
    setTab("learning");
  }, []);

  const onTabListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposing(event)) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const current = TAB_ORDER.indexOf(tab);
    const next: SheHomeTab =
      event.key === "Home"
        ? "home"
        : event.key === "End"
          ? "learning"
          : TAB_ORDER[(Math.max(0, current) + (event.key === "ArrowLeft" ? 2 : 1)) % TAB_ORDER.length]!;
    selectTab(next);
    const container = event.currentTarget;
    const targetId = next === "home" ? "she-tab-home" : next === "evolution" ? "she-tab-growth" : "she-tab-learning";
    const target = container.querySelector<HTMLButtonElement>(`#${targetId}`);
    if (target && typeof target.focus === "function") target.focus();
  };

  return (
    <div className="sf-she-home" data-testid="she-home-page" data-she-tab={tab}>
      <style>{SHE_HOME_CSS}</style>

      <div className="she-head">
        <div className="she-tabs" role="tablist" aria-label="超级肥鱼主页" onKeyDown={onTabListKeyDown}>
          <button
            type="button"
            role="tab"
            id="she-tab-home"
            className="she-tab"
            aria-selected={tab === "home"}
            aria-controls="she-panel-home"
            tabIndex={tab === "home" ? 0 : -1}
            data-testid="she-tab-home"
            data-she-tab-id="home"
            onClick={() => selectTab("home")}
          >
            <HomeTabIcon size={18} />
            {HOME_COPY.homeTab}
          </button>
          <button
            type="button"
            role="tab"
            id="she-tab-growth"
            className="she-tab"
            aria-selected={tab === "evolution"}
            aria-controls="she-panel-evolution"
            tabIndex={tab === "evolution" ? 0 : -1}
            data-testid="she-tab-growth"
            data-she-tab-id="evolution"
            onClick={() => selectTab("evolution")}
          >
            <GrowthTabIcon size={18} />
            {HOME_COPY.growthTab}
          </button>
          <button
            type="button"
            role="tab"
            id="she-tab-learning"
            className="she-tab"
            aria-selected={tab === "learning"}
            aria-controls="she-panel-learning"
            tabIndex={tab === "learning" ? 0 : -1}
            data-testid="she-tab-learning"
            data-she-tab-id="learning"
            onClick={() => selectTab("learning")}
          >
            <LearningTabIcon size={18} />
            {HOME_COPY.learningTab}
          </button>
        </div>
        <span className="she-head-note">{HOME_COPY.headNote}</span>
      </div>

      <div
        id="she-panel-home"
        role="tabpanel"
        aria-labelledby="she-tab-home"
        className="she-tabpanel-fill she-panel-home"
        data-testid="she-home-panel"
        hidden={tab !== "home"}
      >
        <DailyHome
          isActive={pageActive && tab === "home"}
          openSession={openSessionFn}
          focusSignal={homeFocus}
        />
      </div>

      <div
        id="she-panel-evolution"
        role="tabpanel"
        aria-labelledby="she-tab-growth"
        className="she-tabpanel-fill she-panel-evolution"
        data-testid="she-home-growth"
        data-she-tab="evolution"
        hidden={tab !== "evolution"}
      >
        <EvolutionHome
          isActive={pageActive && tab === "evolution"}
          focus={focusProposal}
          onFocusResult={handleFocusResult}
          onOpenRecords={(signalId) => {
            void signalId;
            openLearning("records");
          }}
          onOpenBatches={() => openLearning("batches")}
        />
      </div>

      <div
        id="she-panel-learning"
        role="tabpanel"
        aria-labelledby="she-tab-learning"
        className="she-tabpanel-fill she-panel-learning"
        data-testid="she-home-learning"
        data-she-tab="learning"
        hidden={tab !== "learning"}
      >
        <LearningHome
          isActive={pageActive && tab === "learning"}
          view={learningView}
          onViewChange={setLearningView}
          requestedGroupKind={analysisGroupKind}
          groupKindSeq={analysisSeq}
          onOpenEvolution={() => selectTab("evolution")}
        />
      </div>
    </div>
  );
}
