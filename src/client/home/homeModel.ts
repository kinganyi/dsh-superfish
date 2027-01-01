/**
 * 「超级肥鱼」主场纯函数与固定文案模型（零 React / 零 DOM 依赖）。
 * 舞台在界面上固定播放 `HOME_STAGE_VISUALS.idle` 待机循环视频；
 * 历史反应状态机导出保留给旧类型/旧测试兼容引用。
 */
import { assertPresenceAssetUrl } from "../stage-n1/presence/types.ts";
import {
  SHE_HOME_VIDEO_URLS,
  UI_RESHAPE_ART_URLS,
} from "../agent/home/portrait/assets/manifest.ts";

export type HomeReactionName = "idle" | "greeting" | "listening";
export type HomeReactionRequest = "greeting" | "listening";

export type HomeReactionEvent =
  | { readonly type: "greet" }
  | { readonly type: "listen" }
  | { readonly type: "focus" }
  | { readonly type: "send" }
  | { readonly type: "new-reply" }
  | { readonly type: "reaction-ended" }
  | { readonly type: "timeout" }
  | { readonly type: "reset" };

export interface HomeReactionState {
  readonly reaction: HomeReactionName;
  readonly enteredAtMs: number | null;
  readonly expiresAtMs: number | null;
  /** 最近一次进入反应或反应结束的时刻；用于 2.5 秒交互冷却。 */
  readonly lastInteractionAtMs: number | null;
}

/** 交互冷却：反应结束后 2.5 秒内不再重新触发，反应进行中也需停留满 2.5 秒才允许切换。 */
export const HOME_REACTION_COOLDOWN_MS = 2500;
/** 反应片段约 5.056 秒；6.5 秒兜底超时防止 `ended` 事件缺失时卡在反应态。 */
export const HOME_REACTION_TIMEOUT_MS = 6500;

export function createHomeReactionState(): HomeReactionState {
  return { reaction: "idle", enteredAtMs: null, expiresAtMs: null, lastInteractionAtMs: null };
}

function enterReaction(reaction: HomeReactionRequest, nowMs: number): HomeReactionState {
  return {
    reaction,
    enteredAtMs: nowMs,
    expiresAtMs: nowMs + HOME_REACTION_TIMEOUT_MS,
    lastInteractionAtMs: nowMs,
  };
}

/**
 * 纯函数状态转移：同一输入与同一 `nowMs` 必得同一结果。
 * - greet → greeting；listen / focus / send → listening：冷却期内忽略（返回原状态引用）；
 *   同一种反应重复触发不重播。
 * - new-reply（轮询带回真实新的助手回复）→ greeting：优先于冷却立即反应；若已在 greeting
 *   则只顺延超时窗口，不重播。
 * - reaction-ended / timeout：反应态回到 idle，并从此刻重新起算冷却。
 * - reset：直接回到 idle（保留冷却锚点）。
 */
export function transitionHomeReaction(
  state: HomeReactionState,
  event: HomeReactionEvent,
  nowMs: number,
): HomeReactionState {
  const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : 0;
  switch (event.type) {
    case "greet":
    case "listen":
    case "focus":
    case "send": {
      const wanted: HomeReactionRequest = event.type === "greet" ? "greeting" : "listening";
      if (state.reaction === wanted) return state;
      if (state.reaction === "idle") {
        if (
          state.lastInteractionAtMs !== null
          && now - state.lastInteractionAtMs < HOME_REACTION_COOLDOWN_MS
        ) {
          return state;
        }
        return enterReaction(wanted, now);
      }
      const enteredAt = state.enteredAtMs ?? now;
      if (now - enteredAt < HOME_REACTION_COOLDOWN_MS) return state;
      return enterReaction(wanted, now);
    }
    case "new-reply": {
      if (state.reaction === "greeting") {
        return {
          ...state,
          enteredAtMs: state.enteredAtMs ?? now,
          expiresAtMs: now + HOME_REACTION_TIMEOUT_MS,
          lastInteractionAtMs: now,
        };
      }
      return enterReaction("greeting", now);
    }
    case "reaction-ended":
    case "timeout": {
      if (state.reaction === "idle") return state;
      return { reaction: "idle", enteredAtMs: null, expiresAtMs: null, lastInteractionAtMs: now };
    }
    case "reset": {
      if (state.reaction === "idle") return state;
      return { ...state, reaction: "idle", enteredAtMs: null, expiresAtMs: null };
    }
    default:
      return state;
  }
}

export function isHomeReactionActive(state: HomeReactionState): boolean {
  return state.reaction !== "idle";
}

/** 从状态机快照解析当前是否处于冷却期（给界面按钮做 aria 提示用）。 */
export function isHomeReactionCoolingDown(state: HomeReactionState, nowMs: number): boolean {
  if (state.reaction !== "idle") return true;
  if (state.lastInteractionAtMs === null) return false;
  return nowMs - state.lastInteractionAtMs < HOME_REACTION_COOLDOWN_MS;
}

export interface HomeStageBubble {
  readonly tone: "welcome" | "listen";
  readonly text: string;
  readonly tag: string;
}

export interface HomeStageVisual {
  readonly reaction: HomeReactionName;
  readonly label: string;
  readonly videoUrl: string;
  readonly posterUrl: string;
  readonly portraitUrl: string;
  readonly loop: boolean;
  readonly bubble: HomeStageBubble | null;
}

/** 主场舞台柔和铺底的已有场景图（静态 HTTP 路由单源常量）。 */
export const HOME_STAGE_BACKGROUND_URL = assertPresenceAssetUrl(
  UI_RESHAPE_ART_URLS.studioBg,
  "主场舞台背景地址",
);

/** 金瞳立绘主帧（认真平静）与微笑差分帧；「她的成长」舞台同样复用这对真实素材。 */
export const HOME_SHE_MASTER_URL = assertPresenceAssetUrl(
  UI_RESHAPE_ART_URLS.sheMaster,
  "金瞳立绘主帧地址",
);
export const HOME_SHE_SMILE_URL = assertPresenceAssetUrl(
  UI_RESHAPE_ART_URLS.sheSmile,
  "金瞳立绘微笑帧地址",
);
/** 非人物静物水彩小画（空态点缀；不冒充人物立绘）。 */
export const HOME_STILL_LIFE_URL = assertPresenceAssetUrl(
  UI_RESHAPE_ART_URLS.stillLife,
  "静物水彩点缀地址",
);

export const HOME_VIDEO_URLS: Readonly<Record<HomeReactionName, string>> = {
  idle: assertPresenceAssetUrl(SHE_HOME_VIDEO_URLS.idleLoop, "待机视频地址"),
  greeting: assertPresenceAssetUrl(SHE_HOME_VIDEO_URLS.greetSmile, "招呼视频地址"),
  listening: assertPresenceAssetUrl(SHE_HOME_VIDEO_URLS.listen, "倾听视频地址"),
};

const HOME_POSTER_URLS: Readonly<Record<HomeReactionName, string>> = {
  idle: assertPresenceAssetUrl(UI_RESHAPE_ART_URLS.sheMaster, "待机海报地址"),
  greeting: assertPresenceAssetUrl(UI_RESHAPE_ART_URLS.sheSmile, "招呼海报地址"),
  listening: assertPresenceAssetUrl(UI_RESHAPE_ART_URLS.sheMaster, "倾听海报地址"),
};

export const HOME_STAGE_VISUALS: Readonly<Record<HomeReactionName, HomeStageVisual>> = {
  idle: {
    reaction: "idle",
    label: "待机中",
    videoUrl: HOME_VIDEO_URLS.idle,
    posterUrl: HOME_POSTER_URLS.idle,
    portraitUrl: HOME_POSTER_URLS.idle,
    loop: true,
    bubble: null,
  },
  greeting: {
    reaction: "greeting",
    label: "开心招呼",
    videoUrl: HOME_VIDEO_URLS.greeting,
    posterUrl: HOME_POSTER_URLS.greeting,
    portraitUrl: HOME_POSTER_URLS.greeting,
    loop: false,
    bubble: null,
  },
  listening: {
    reaction: "listening",
    label: "认真倾听",
    videoUrl: HOME_VIDEO_URLS.listening,
    posterUrl: HOME_POSTER_URLS.listening,
    portraitUrl: HOME_POSTER_URLS.listening,
    loop: false,
    bubble: null,
  },
};

export function resolveHomeStageVisual(reaction: HomeReactionName): HomeStageVisual {
  return HOME_STAGE_VISUALS[reaction] ?? HOME_STAGE_VISUALS.idle;
}

/** 界面固定文案（集中单源，便于单测核对诚实红线）。 */
export const HOME_COPY = {
  homeTab: "日常总控",
  growthTab: "系统进化",
  learningTab: "经验学习",
  settingsLabel: "设置",
  refreshLabel: "刷新对话",
  statusThinking: "正在思考…",
  statusExecuting: "正在执行工具…",
  statusConnecting: "连接中…",
  statusOffline: "连接失败",
  statusReady: "就绪",
  chatTitle: "对她说句话",
  chatPlaceholder: "想对她说什么，Enter 发送",
  chatSubmit: "发送",
  chatSending: "正在思考…",
  chatEmptyWelcome: "我在，想聊什么或需要我做什么，直接说就好。",
  refresh: "刷新",
  refreshing: "刷新中…",
  messagesLoading: "正在读取对话…",
  messagesRetry: "重新读取",
  sendFailed: "这条消息没能送达，请重试。",
  replyFailed: "这次回复未能完成，请稍后再试。",
  grantTitlePrefix: "工具授权",
  grantAllow: "允许这一次",
  grantDeny: "拒绝",
  grantExecuting: "执行中…",
  grantStatePending: "待你确认",
  grantStateExecuted: "已执行",
  grantStateDenied: "已拒绝",
  grantStateFailed: "失败",
  messageUserLabel: "我",
  messageAssistantLabel: "超级肥鱼",
  messageTimeUnknown: "时间未记录",
  growthNavNotFound: "未找到该提案（可能已被处理）",
} as const;

/** 日常会话增量轮询间隔（适度轮询，避免高频打扰宿主）。 */
export const HOME_DAILY_POLL_MS = 4000;
/** 日常消息首屏/单次增量分页大小。 */
export const HOME_DAILY_PAGE_LIMIT = 50;
/** 成功提示自动消失（失败提示保留到下一次操作）。 */
export const HOME_SUCCESS_NOTICE_MS = 4000;

export interface HomePendingItem {
  readonly id: string;
  readonly kind: "approval" | "proposal";
  /** 高风险审批的真实审批单 id（点击后精准带 approvalId 处理，不丢目标）。 */
  readonly approvalId: string | null;
  /** 仅真实进化提案带 proposalId；高风险审批只做真实子页跳转。 */
  readonly proposalId: string | null;
  readonly title: string;
  readonly summary: string;
  readonly chip: string;
  readonly tone: "danger" | "gold" | "blue";
  /** 真实备注（审批 note / 提案故事卡说明），没有则为空串。 */
  readonly note: string;
}

export interface HomePendingSource {
  readonly ready?: readonly {
    readonly proposalId: string;
    readonly title?: string;
    readonly riskTier?: string;
    readonly storyCard?: {
      readonly headline?: string;
      readonly proposedTitle?: string;
      readonly impactSummary?: string;
      readonly evidenceBasis?: string;
      readonly originStory?: string;
    };
  }[];
  readonly highRiskApprovals?: readonly {
    readonly approvalId: string;
    readonly headline?: string;
    readonly note?: string;
    readonly requestedBy?: string;
  }[];
}

function firstNonEmpty(...values: readonly (string | undefined)[]): string {
  for (const value of values) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed) return trimmed;
  }
  return "";
}

/**
 * 把真实 `/evolution/inbox` 数据映射为「今天等你拍板」条目：
 * 先列高风险审批，再列已就绪的进化提案；空数据返回空数组（界面显示真实空态）。
 */
export function buildHomePendingItems(inbox: HomePendingSource | null | undefined): readonly HomePendingItem[] {
  if (!inbox) return [];
  const items: HomePendingItem[] = [];
  for (const approval of inbox.highRiskApprovals ?? []) {
    const id = firstNonEmpty(approval.approvalId);
    if (!id) continue;
    items.push({
      id: `approval:${id}`,
      kind: "approval",
      approvalId: id,
      proposalId: null,
      title: firstNonEmpty(approval.headline, "有一条高风险操作等你确认"),
      summary: firstNonEmpty(
        approval.note,
        approval.requestedBy ? `由 ${approval.requestedBy} 发起` : "",
        "需要你本人确认后才继续",
      ),
      note: firstNonEmpty(approval.note),
      chip: "高风险确认",
      tone: "danger",
    });
  }
  for (const proposal of inbox.ready ?? []) {
    const proposalId = firstNonEmpty(proposal.proposalId);
    if (!proposalId) continue;
    const tier = proposal.riskTier === "high" ? "danger" : proposal.riskTier === "medium" ? "gold" : "blue";
    items.push({
      id: `proposal:${proposalId}`,
      kind: "proposal",
      approvalId: null,
      proposalId,
      title: firstNonEmpty(proposal.title, proposal.storyCard?.headline, proposal.storyCard?.proposedTitle, "有一条进化提案等你拍板"),
      summary: firstNonEmpty(
        proposal.storyCard?.impactSummary,
        proposal.storyCard?.headline,
        "点开看看它的证据与影响",
      ),
      note: firstNonEmpty(proposal.storyCard?.evidenceBasis, proposal.storyCard?.originStory),
      chip: tier === "danger" ? "高风险提案" : tier === "gold" ? "中风险提案" : "进化提案",
      tone: tier,
    });
  }
  return items;
}
