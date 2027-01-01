/**
 * 待机随机小动作调度器（Ambient Action Scheduler）。
 * 按固定节拍轮询，每轮结束在满足概率、冷却、页面可见与未减少动效时，
 * 抽取一个动作键回调给调用方；动作期间不重抽，动作结束后进入冷却轮数。
 */
import type { AmbientSchedulerState, TimerDriver, TimerHandle } from './types.ts';

/** 默认循环节拍（毫秒）。 */
export const DEFAULT_AMBIENT_LOOP_MS = 6000;
/** 默认命中概率。 */
export const DEFAULT_AMBIENT_PROBABILITY = 0.25;
/** 默认动作结束后的冷却轮数。 */
export const DEFAULT_AMBIENT_COOLDOWN_LOOPS = 1;

/** 待机小动作调度器配置。 */
export interface AmbientActionSchedulerOptions extends TimerDriver {
  /** 一轮节拍时长（毫秒），默认 6000。 */
  loopDurationMs?: number;
  /** 每轮结束触发动作的概率，范围 0~1，默认 0.25。 */
  probability?: number;
  /** 可抽取的动作键列表；空数组表示不触发任何动作。 */
  actions: readonly string[];
  /** 动作结束后的冷却轮数，默认 1。 */
  cooldownLoops?: number;
  /** 随机数源，返回 [0,1)，默认 Math.random。 */
  rng?: () => number;
  /** 页面是否隐藏；隐藏时不触发动作。 */
  isHidden?: () => boolean;
  /** 是否减少动效；为 true 时不触发动作。 */
  reducedMotion?: boolean | (() => boolean);
  /** 命中动作时回调，参数为挑中的动作键。 */
  onAction?: (actionKey: string) => void;
  /** 状态切换时的可选通知，便于界面同步。 */
  onStateChange?: (state: AmbientSchedulerState) => void;
}

/** 待机小动作调度器对外接口。 */
export interface AmbientActionScheduler {
  /** 启动循环（重复调用不会叠加计时器）。 */
  start(): void;
  /** 停止循环并复位到 idle，清空冷却。 */
  stop(): void;
  /** 外部告知动作已结束：回到 idle 并开始计算冷却轮数。 */
  notifyActionEnded(): void;
  /** 当前状态（idle 或 action）。 */
  getState(): AmbientSchedulerState;
}

function sanitizeLoopDuration(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, value);
}

function sanitizeProbability(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function sanitizeCooldown(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

/** 创建待机随机小动作调度器；rng、计时器、可见性与动效开关均可注入。 */
export function createAmbientActionScheduler(
  options: AmbientActionSchedulerOptions,
): AmbientActionScheduler {
  const loopDurationMs = sanitizeLoopDuration(options.loopDurationMs, DEFAULT_AMBIENT_LOOP_MS);
  const probability = sanitizeProbability(options.probability, DEFAULT_AMBIENT_PROBABILITY);
  const cooldownLoops = sanitizeCooldown(options.cooldownLoops, DEFAULT_AMBIENT_COOLDOWN_LOOPS);
  const actions: string[] = Array.isArray(options.actions)
    ? options.actions.filter((action): action is string => typeof action === 'string' && action.length > 0)
    : [];
  const rng = options.rng ?? Math.random;
  const isHidden = options.isHidden ?? (() => false);

  const setTimer: (callback: () => void, ms: number) => TimerHandle =
    options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer: (handle: TimerHandle) => void =
    options.clearTimer ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); });

  let running = false;
  let state: AmbientSchedulerState = 'idle';
  let cooldownRemaining = 0;
  let timerHandle: TimerHandle = undefined;
  let scheduled = false;

  function currentState(): AmbientSchedulerState {
    return state;
  }

  function transition(next: AmbientSchedulerState): void {
    if (state === next) return;
    state = next;
    try {
      options.onStateChange?.(next);
    } catch {
      /* 通知异常不影响调度 */
    }
  }

  function clearLoopTimer(): void {
    if (!scheduled) return;
    scheduled = false;
    clearTimer(timerHandle);
    timerHandle = undefined;
  }

  function nextRandom(): number {
    try {
      const value = rng();
      if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
      if (value < 0) return 0;
      return value;
    } catch {
      return 1;
    }
  }

  function hidden(): boolean {
    try {
      return isHidden() === true;
    } catch {
      return true;
    }
  }

  function motionDisabled(): boolean {
    const flag = options.reducedMotion;
    if (typeof flag === 'function') {
      try {
        return flag() === true;
      } catch {
        return true;
      }
    }
    return flag === true;
  }

  function scheduleLoop(): void {
    if (!running || scheduled) return;
    scheduled = true;
    timerHandle = setTimer(() => {
      scheduled = false;
      timerHandle = undefined;
      if (!running) return;
      onLoopEnd();
    }, loopDurationMs);
  }

  function onLoopEnd(): void {
    // 先排下一轮，保证回调里 stop() 或状态切换后节拍仍然一致
    scheduleLoop();
    if (state === 'action') return;
    if (cooldownRemaining > 0) {
      cooldownRemaining -= 1;
      return;
    }
    if (hidden() || motionDisabled()) return;
    if (actions.length === 0) return;
    const roll = nextRandom();
    if (!(roll < probability)) return;
    const pick = nextRandom();
    const index = Math.min(actions.length - 1, Math.max(0, Math.floor(pick * actions.length)));
    const actionKey = actions[index];
    if (actionKey === undefined) return;
    cooldownRemaining = 0;
    transition('action');
    // 状态通知里可能同步调用 stop()/notifyActionEnded()，用读取函数避免被收窄
    if (currentState() !== 'action') return;
    try {
      options.onAction?.(actionKey);
    } catch {
      /* 动作回调异常不拖垮循环 */
    }
  }

  function start(): void {
    if (running) return;
    running = true;
    cooldownRemaining = 0;
    scheduleLoop();
  }

  function stop(): void {
    running = false;
    clearLoopTimer();
    cooldownRemaining = 0;
    transition('idle');
  }

  function notifyActionEnded(): void {
    if (state !== 'action') return;
    transition('idle');
    cooldownRemaining = cooldownLoops;
  }

  return {
    start,
    stop,
    notifyActionEnded,
    getState: () => state,
  };
}
