/**
 * Whitelisted guide-session prompt contributions.
 *
 * Static rules go through `systemPrompt.section`, changing progress through
 * `systemPrompt.context`. Both providers render only for the dedicated guide
 * host session id, so every other DSH session receives an empty string.
 */
import { extractHostSessionId } from "../../host-session-identity.ts";
import { safeService, type HostContextLike } from "../../../host/host-ctx.ts";

export const GUIDE_PROMPT_SECTION_NAME = "superfish:onboarding-guide-rules";
export const GUIDE_PROMPT_CONTEXT_NAME = "superfish:onboarding-guide-progress";
export const GUIDE_PROMPT_SECTION_ORDER = 545;
export const GUIDE_PROMPT_CONTEXT_ORDER = 565;

export const GUIDE_RULES_SECTION = [
  "【SuperFish 新手指引】",
  "当前会话是新手引导专用会话，用来帮用户把已有的 DSH 工作区与会话整理成一个 SuperFish 项目。",
  "1. 这里只做说明、归纳和草案建议，不直接创建项目、不新建伙伴、不修改伙伴或职能正文、不发布职能、不授予权限。",
  "2. 正式创建项目、绑定已有会话、设置目标、任命岗位、对外发送、删除数据、发布职能等动作，都必须由用户在界面中明确点击或本人确认；模型输出只是草案，不是授权。",
  "3. SuperFish 常用入口：项目页查看目标、会话、资料和成果；资料页查看已确认资料；成果按真实交付记录展示；项目会话页管理岗位与负责伙伴。",
  "4. 只依据真实会话和已确认资料作答；不确定就明确说明，不编造作品、记忆、进度或完成状态。",
  "5. 用户追问如何使用时，用简短步骤说明下一步可以做什么，并提醒需要本人确认的动作。",
].join("\n");

export interface GuidePromptState {
  hostSessionId: string | null;
  progress: string;
}

export interface DshPromptServiceLike {
  section?(section: {
    readonly name: string;
    readonly order: number;
    readonly text: string | ((context?: unknown) => string);
    readonly interpolate?: boolean;
  }): (() => void) | undefined;
  context?(context: {
    readonly name: string;
    readonly order: number;
    readonly text: string | ((context?: unknown) => string);
    readonly required?: boolean;
    readonly interpolate?: boolean;
  }): (() => void) | undefined;
}

interface GuidePromptHolder {
  readonly state: GuidePromptState;
  installed: boolean;
}

const holders = new WeakMap<object, GuidePromptHolder>();

function holderFor(ctx: HostContextLike): GuidePromptHolder | null {
  if (!ctx || typeof ctx !== "object") return null;
  let holder = holders.get(ctx as object);
  if (!holder) {
    holder = { state: { hostSessionId: null, progress: "尚未开始归纳。" }, installed: false };
    holders.set(ctx as object, holder);
  }
  return holder;
}

function disposeLate(fn: unknown): void {
  if (typeof fn === "function") {
    try { (fn as () => void)(); } catch { /* best effort */ }
  }
}

/** Install the two whitelisted providers once per host context. */
export function installGuidePrompt(ctx: HostContextLike, initial?: Partial<GuidePromptState>): void {
  const holder = holderFor(ctx);
  if (!holder) return;
  if (initial && typeof initial.hostSessionId === "string") holder.state.hostSessionId = initial.hostSessionId;
  if (initial && typeof initial.progress === "string" && initial.progress.trim()) holder.state.progress = initial.progress;
  if (holder.installed) return;
  const service = safeService<DshPromptServiceLike>(ctx, "systemPrompt");
  if (!service) return;
  const matches = (context: unknown): boolean => {
    const hostSessionId = holder.state.hostSessionId;
    if (!hostSessionId) return false;
    return extractHostSessionId(context) === hostSessionId;
  };
  const disposers: Array<() => void> = [];
  try {
    if (typeof service.section === "function") {
      const off = service.section({
        name: GUIDE_PROMPT_SECTION_NAME,
        order: GUIDE_PROMPT_SECTION_ORDER,
        interpolate: false,
        text(context?: unknown) {
          return matches(context) ? GUIDE_RULES_SECTION : "";
        },
      });
      if (off) disposers.push(off);
    }
    if (typeof service.context === "function") {
      const off = service.context({
        name: GUIDE_PROMPT_CONTEXT_NAME,
        order: GUIDE_PROMPT_CONTEXT_ORDER,
        required: false,
        interpolate: false,
        text(context?: unknown) {
          if (!matches(context)) return "";
          const progress = holder.state.progress.trim() || "尚未开始归纳。";
          return `【当前引导进度】${progress}`;
        },
      });
      if (off) disposers.push(off);
    }
  } catch {
    for (const off of disposers) disposeLate(off);
    return;
  }
  holder.installed = disposers.length > 0;
  if (holder.installed && typeof ctx.effect === "function") {
    try {
      ctx.effect(() => () => {
        for (const off of disposers) disposeLate(off);
        holder.installed = false;
      }, "superfish:onboarding-guide-prompt");
    } catch { /* host lifetime still owns the registrations */ }
  }
}

/** Update the guide session id and/or progress shown by the context provider. */
export function updateGuidePrompt(
  ctx: HostContextLike,
  state: { hostSessionId?: string | null; progress?: string },
): void {
  const holder = holderFor(ctx);
  if (!holder) return;
  if (state.hostSessionId !== undefined) holder.state.hostSessionId = state.hostSessionId;
  if (typeof state.progress === "string" && state.progress.trim()) holder.state.progress = state.progress.trim();
}
