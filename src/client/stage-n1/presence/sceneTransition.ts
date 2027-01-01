/**
 * 角色存在舞台的四拍镜头过渡状态机与浏览器图层源工厂。
 *
 * 正常路线：leaving（离开旧场景、准备过渡源）→ start（过渡源首帧上屏）→
 * swap（调用方换底层页面）→ enter（放回控件，即使源未就绪也保底触发）→
 * fade → done（目标源上屏后收尾回 idle）。
 * 任何异常都会先把目标场景落地（补 enter、fallback、done），再回调 onError，绝不卡死。
 */
import type {
  SceneTransitionEvent,
  SceneTransitionFailureContext,
  SceneTransitionPhase,
  SceneVisualKind,
  SceneVisualSource,
  TimerDriver,
  TimerHandle,
} from './types.ts';

/** 默认换底层页面时间（毫秒）。 */
export const DEFAULT_SWAP_MS = 200;
/** 默认放回控件时间（毫秒）。 */
export const DEFAULT_ENTER_MS = 1000;
/** 默认视觉开始交接时间（毫秒）。 */
export const DEFAULT_HANDOFF_MS = 2000;
/** 默认等待目标源上屏的超时时间（毫秒）。 */
export const DEFAULT_HANDOFF_TIMEOUT_MS = 4000;

/** 一条目标场景的过渡路线：过渡视觉源与目标场景视觉源都按需新建。 */
export interface SceneTransitionRoute {
  /** 每次进入该路线时创建过渡视觉源（控制器负责释放）。 */
  createSource: () => SceneVisualSource;
  /** 目标场景落地时等待上屏的视觉源；不提供表示目标无需等待。 */
  createTargetSource?: () => SceneVisualSource;
}

/** 过渡状态机配置。 */
export interface SceneTransitionOptions extends TimerDriver {
  /** 按目标场景标识索引的路线表；找不到路线时走 direct 直通。 */
  routes?: Readonly<Record<string, SceneTransitionRoute>>;
  /** 换底层页面的时机（毫秒），默认 200；源有时长时取 min(swapMs, durationMs * 0.15)。 */
  swapMs?: number;
  /** 放回控件的时机（毫秒），默认 1000。 */
  enterMs?: number;
  /** 视觉开始交接的时机（毫秒），默认 2000；也可由 notifyVisualEnding() 提前触发。 */
  handoffMs?: number;
  /** 交接后等待目标源上屏的超时时间（毫秒），默认 4000。 */
  handoffTimeoutMs?: number;
  /** 是否减少动效；为 true 时 go() 直接原子切换并抛 direct 事件。 */
  reducedMotion?: boolean | (() => boolean);
  /** 初始场景标识，默认 null。 */
  initialScene?: string | null;
  /** 节拍事件监听；监听器自身抛错不会影响状态机继续推进。 */
  onEvent?: (event: SceneTransitionEvent) => void;
  /** 源准备或呈现异常时的回调；调用时机在 fallback 与 done 事件之后。 */
  onError?: (error: unknown, context: SceneTransitionFailureContext) => void;
}

/** go() 的可选参数。 */
export interface SceneTransitionGoOptions {
  /** 进行中是否缓存本次目标；最多只保留最新 1 个，在 done 后接续。 */
  queueNext?: boolean;
}

/** 过渡状态机对外接口。 */
export interface SceneTransitionController {
  /** 请求切到目标场景；进行中且未开启 queueNext 时返回 false。 */
  go(toScene: string, options?: SceneTransitionGoOptions): boolean;
  /** 外部告知视觉已提前结束，立即进入交接（等待目标源上屏）。 */
  notifyVisualEnding(): void;
  /** 中断当前过渡：清理全部计时器与源、复位 idle，不伪造 done，也不触发排队目标。 */
  interrupt(): void;
  /** 当前阶段。 */
  getState(): SceneTransitionPhase;
  /** 当前场景标识（swap 或落地后为目标场景）。 */
  getCurrentScene(): string | null;
}

interface ActiveRun {
  from: string | null;
  to: string;
  route: SceneTransitionRoute;
  phase: Exclude<SceneTransitionPhase, 'idle'>;
  transitionSource: SceneVisualSource | null;
  targetSource: SceneVisualSource | null;
  timers: Set<TimerHandle>;
  startEmitted: boolean;
  swapEmitted: boolean;
  enterEmitted: boolean;
  handoffStarted: boolean;
  targetSettled: boolean;
  finished: boolean;
}

function sanitizeDuration(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function resolveSwapMs(durationMs: number | undefined, swapMs: number): number {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.min(swapMs, durationMs * 0.15);
  }
  return swapMs;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * 创建四拍镜头过渡状态机。
 * 计时器、随机源与图层源工厂都可注入，方便在 jsdom / 单测里精确控制完成时机。
 */
export function createSceneTransitionController(
  options: SceneTransitionOptions = {},
): SceneTransitionController {
  const swapMsLimit = sanitizeDuration(options.swapMs, DEFAULT_SWAP_MS);
  const enterMs = sanitizeDuration(options.enterMs, DEFAULT_ENTER_MS);
  const handoffMs = sanitizeDuration(options.handoffMs, DEFAULT_HANDOFF_MS);
  const handoffTimeoutMs = sanitizeDuration(options.handoffTimeoutMs, DEFAULT_HANDOFF_TIMEOUT_MS);

  const setTimer: (callback: () => void, ms: number) => TimerHandle =
    options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer: (handle: TimerHandle) => void =
    options.clearTimer ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); });

  let currentScene: string | null = options.initialScene ?? null;
  let active: ActiveRun | null = null;
  let queuedTarget: string | null = null;

  function emit(event: SceneTransitionEvent): void {
    const listener = options.onEvent;
    if (!listener) return;
    try {
      listener(event);
    } catch {
      /* 监听器异常不能拖垮状态机 */
    }
  }

  function findRoute(toScene: string): SceneTransitionRoute | undefined {
    const routes = options.routes;
    if (!routes || !Object.prototype.hasOwnProperty.call(routes, toScene)) return undefined;
    const route = routes[toScene];
    if (!route || typeof route.createSource !== 'function') return undefined;
    return route;
  }

  function isReducedMotion(): boolean {
    const flag = options.reducedMotion;
    if (typeof flag === 'function') {
      try {
        return flag() === true;
      } catch {
        return false;
      }
    }
    return flag === true;
  }

  function schedule(run: ActiveRun, ms: number, task: () => void): void {
    let handle: TimerHandle = undefined;
    let fired = false;
    const wrapped = (): void => {
      fired = true;
      run.timers.delete(handle);
      if (active !== run || run.finished) return;
      task();
    };
    handle = setTimer(wrapped, Math.max(0, ms));
    if (!fired) run.timers.add(handle);
  }

  function clearTimers(run: ActiveRun): void {
    for (const handle of run.timers) clearTimer(handle);
    run.timers.clear();
  }

  function disposeSource(source: SceneVisualSource | null): void {
    if (!source) return;
    try {
      source.dispose();
    } catch {
      /* 释放失败不阻断收尾 */
    }
  }

  function disposeRun(run: ActiveRun): void {
    disposeSource(run.transitionSource);
    run.transitionSource = null;
    disposeSource(run.targetSource);
    run.targetSource = null;
  }

  function emitSwap(run: ActiveRun): void {
    if (run.finished || run.swapEmitted) return;
    run.swapEmitted = true;
    if (run.phase === 'leaving') run.phase = 'active';
    currentScene = run.to;
    emit({ type: 'swap', from: run.from, to: run.to });
  }

  function emitEnter(run: ActiveRun): void {
    if (run.finished || run.enterEmitted) return;
    run.enterEmitted = true;
    if (run.phase === 'leaving') run.phase = 'active';
    emit({ type: 'enter', from: run.from, to: run.to });
  }

  /** 正常交接或保底落地前，保证 swap 与 enter 都已按序发出。 */
  function ensureEntered(run: ActiveRun): void {
    if (!run.swapEmitted) emitSwap(run);
    if (active !== run || run.finished) return;
    if (!run.enterEmitted) emitEnter(run);
  }

  function finishRun(run: ActiveRun, withFade: boolean): string | null {
    if (run.finished) return null;
    run.finished = true;
    clearTimers(run);
    if (withFade) {
      run.phase = 'fading';
      emit({ type: 'fade', from: run.from, to: run.to });
      if (active !== run) return null;
    }
    if (active === run) active = null;
    currentScene = run.to;
    const pending = queuedTarget;
    queuedTarget = null;
    emit({ type: 'done', from: run.from, to: run.to });
    disposeRun(run);
    return pending;
  }

  function resumeQueued(pending: string | null): void {
    if (pending === null) return;
    if (active !== null) {
      if (queuedTarget === null) queuedTarget = pending;
      return;
    }
    go(pending);
  }

  function completeHandoff(run: ActiveRun): void {
    if (active !== run || run.finished) return;
    ensureEntered(run);
    if (active !== run || run.finished) return;
    const pending = finishRun(run, true);
    resumeQueued(pending);
  }

  function fallbackToTarget(run: ActiveRun): void {
    if (active !== run || run.finished) return;
    ensureEntered(run);
    if (active !== run || run.finished) return;
    emit({ type: 'fallback', from: run.from, to: run.to, reason: 'handoff-timeout' });
    if (active !== run || run.finished) return;
    const pending = finishRun(run, false);
    resumeQueued(pending);
  }

  /** 先落地目标（补 enter 若未发 + fallback + done）再回调 onError。 */
  function failRun(run: ActiveRun, error: unknown): void {
    if (active !== run || run.finished) return;
    if (!run.enterEmitted) emitEnter(run);
    if (active !== run || run.finished) return;
    emit({ type: 'fallback', from: run.from, to: run.to, reason: 'error' });
    if (active !== run || run.finished) return;
    const pending = finishRun(run, false);
    const context: SceneTransitionFailureContext = { from: run.from, to: run.to };
    try {
      options.onError?.(error, context);
    } catch {
      /* 错误回调自身异常不再外泄 */
    }
    resumeQueued(pending);
  }

  function beginHandoff(run: ActiveRun): void {
    if (active !== run || run.finished || run.handoffStarted) return;
    run.handoffStarted = true;
    run.phase = 'handoff';

    let target: SceneVisualSource | undefined;
    try {
      target = run.route.createTargetSource?.();
    } catch (error) {
      failRun(run, error);
      return;
    }
    if (!target) {
      completeHandoff(run);
      return;
    }
    run.targetSource = target;

    schedule(run, handoffTimeoutMs, () => {
      if (active !== run || run.finished || run.targetSettled) return;
      run.targetSettled = true;
      fallbackToTarget(run);
    });

    try {
      const prepared = target.prepare();
      if (isPromiseLike(prepared)) {
        Promise.resolve(prepared).catch((error: unknown) => failRun(run, error));
      }
    } catch (error) {
      failRun(run, error);
      return;
    }

    let presented: Promise<void>;
    try {
      presented = Promise.resolve(target.whenPresented());
    } catch (error) {
      failRun(run, error);
      return;
    }
    presented.then(
      () => {
        if (active !== run || run.finished || run.targetSettled) return;
        run.targetSettled = true;
        completeHandoff(run);
      },
      (error: unknown) => {
        if (active !== run || run.finished || run.targetSettled) return;
        run.targetSettled = true;
        failRun(run, error);
      },
    );
  }

  function startRun(from: string | null, to: string, route: SceneTransitionRoute): void {
    const run: ActiveRun = {
      from,
      to,
      route,
      phase: 'leaving',
      transitionSource: null,
      targetSource: null,
      timers: new Set<TimerHandle>(),
      startEmitted: false,
      swapEmitted: false,
      enterEmitted: false,
      handoffStarted: false,
      targetSettled: false,
      finished: false,
    };
    active = run;
    emit({ type: 'leaving', from, to });
    if (active !== run || run.finished) return;

    let source: SceneVisualSource;
    try {
      source = route.createSource();
    } catch (error) {
      failRun(run, error);
      return;
    }
    run.transitionSource = source;

    try {
      const prepared = source.prepare();
      if (isPromiseLike(prepared)) {
        Promise.resolve(prepared).catch((error: unknown) => failRun(run, error));
      }
    } catch (error) {
      failRun(run, error);
      return;
    }

    let presented: Promise<void>;
    try {
      presented = Promise.resolve(source.whenPresented());
    } catch (error) {
      failRun(run, error);
      return;
    }
    presented.then(
      () => {
        if (active !== run || run.finished || run.startEmitted) return;
        if (run.enterEmitted || run.handoffStarted) return;
        run.startEmitted = true;
        if (run.phase === 'leaving') run.phase = 'active';
        emit({ type: 'start', from: run.from, to: run.to });
      },
      (error: unknown) => failRun(run, error),
    );

    const swapMs = resolveSwapMs(source.durationMs, swapMsLimit);
    schedule(run, swapMs, () => {
      emitSwap(run);
    });
    schedule(run, enterMs, () => {
      ensureEntered(run);
    });
    schedule(run, handoffMs, () => {
      beginHandoff(run);
    });
  }

  function go(toScene: string, goOptions: SceneTransitionGoOptions = {}): boolean {
    if (active !== null) {
      if (goOptions.queueNext !== true) return false;
      queuedTarget = toScene;
      return true;
    }
    const route = findRoute(toScene);
    if (isReducedMotion() || !route) {
      const from = currentScene;
      currentScene = toScene;
      emit({ type: 'direct', from, to: toScene });
      return true;
    }
    startRun(currentScene, toScene, route);
    return true;
  }

  function notifyVisualEnding(): void {
    if (!active || active.finished || active.handoffStarted) return;
    beginHandoff(active);
  }

  function interrupt(): void {
    queuedTarget = null;
    const run = active;
    if (!run) return;
    active = null;
    clearTimers(run);
    disposeRun(run);
    run.finished = true;
  }

  return {
    go,
    notifyVisualEnding,
    interrupt,
    getState: () => (active ? active.phase : 'idle'),
    getCurrentScene: () => currentScene,
  };
}

/** 静态图层源（立绘、场景插画、分层图）工厂的配置。 */
export interface ImageVisualSourceOptions {
  /** 文档注入点；缺省取全局 document，缺失文档或 jsdom 环境时直接视为可呈现。 */
  document?: Document;
  /** 静态图层的形态标记，默认 still。 */
  kind?: 'still' | 'layers';
  /** 可选的展示时长（毫秒）。 */
  durationMs?: number;
}

/** 视频图层源工厂的配置。 */
export interface VideoVisualSourceOptions {
  /** 文档注入点；缺省取全局 document，缺失文档或 jsdom 环境时直接视为可呈现。 */
  document?: Document;
  /** 可选的展示时长（毫秒），用于过渡节奏按比例收紧。 */
  durationMs?: number;
  /** 是否静音，默认 true（静音才允许自动播放首帧）。 */
  muted?: boolean;
  /** 是否循环播放，默认 false。 */
  loop?: boolean;
}

/** 通用图层源工厂配置。 */
export interface SceneVisualSourceOptions extends VideoVisualSourceOptions {
  /** 呈现形态；video 走视频源，still 与 layers 走静态图源。 */
  kind?: SceneVisualKind;
}

function resolveSourceDocument(explicit?: Document): Document | undefined {
  if (explicit) return explicit;
  return typeof document === 'undefined' ? undefined : document;
}

/** 只有真实浏览器文档才值得等待加载；缺失文档或 jsdom 环境优雅降级。 */
function documentCanPresent(doc: Document | undefined): doc is Document {
  if (!doc || typeof doc.createElement !== 'function') return false;
  try {
    const view = doc.defaultView;
    const userAgent = view?.navigator?.userAgent
      ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent);
    if (/jsdom/i.test(userAgent)) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * 静态图层源工厂：浏览器里用 Image.decode 检测可呈现，失败或不支持时退回 onload；
 * jsdom 或没有 document 的环境立即 resolve，方便纯逻辑测试。
 */
export function createImageVisualSource(
  url: string,
  options: ImageVisualSourceOptions = {},
): SceneVisualSource {
  const doc = resolveSourceDocument(options.document);
  const canPresent = documentCanPresent(doc);
  const kind = options.kind ?? 'still';
  let element: HTMLImageElement | null = null;
  let prepared = false;
  let disposed = false;
  let presented: Promise<void> | null = null;
  let detach: (() => void) | null = null;

  const prepare = (): void => {
    if (prepared || disposed || !canPresent) {
      prepared = true;
      return;
    }
    prepared = true;
    try {
      const img = doc.createElement('img');
      img.decoding = 'async';
      element = img;
      img.src = url;
    } catch {
      element = null;
    }
  };

  const whenPresented = (): Promise<void> => {
    if (disposed || !canPresent) return Promise.resolve();
    if (!prepared) prepare();
    if (presented) return presented;
    const img = element;
    if (!img) return Promise.resolve();
    presented = new Promise<void>((resolve, reject) => {
      let settled = false;
      let removeListeners: () => void = () => {};
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        removeListeners();
        detach = null;
        if (error === undefined) resolve();
        else reject(error);
      };
      const onLoad = (): void => finish();
      const onError = (): void => finish(new Error('场景图层加载失败'));
      removeListeners = (): void => {
        img.removeEventListener('load', onLoad);
        img.removeEventListener('error', onError);
      };
      detach = removeListeners;
      if (img.complete && img.naturalWidth > 0) {
        finish();
        return;
      }
      img.addEventListener('load', onLoad);
      img.addEventListener('error', onError);
      if (typeof img.decode === 'function') {
        try {
          const decoded = img.decode();
          if (isPromiseLike(decoded)) {
            Promise.resolve(decoded).then(
              () => finish(),
              () => { /* 解码失败时等 onload 或 onerror 定论 */ },
            );
          }
        } catch {
          /* 不支持 decode 的环境退回 onload */
        }
      }
    });
    return presented;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (detach) {
      detach();
      detach = null;
    }
    const img = element;
    element = null;
    if (img) {
      try {
        img.removeAttribute('src');
      } catch {
        /* 忽略释放期异常 */
      }
    }
  };

  const source: SceneVisualSource = { url, kind, prepare, whenPresented, dispose };
  if (typeof options.durationMs === 'number') {
    return { ...source, durationMs: options.durationMs };
  }
  return source;
}

/**
 * 视频图层源工厂：浏览器里优先用 requestVideoFrameCallback 等首帧真正上屏，
 * 不支持或自动播放受限时降级用 loadeddata 判定，并且只结算一次；
 * jsdom 或没有 document 的环境立即 resolve。
 */
export function createVideoVisualSource(
  url: string,
  options: VideoVisualSourceOptions = {},
): SceneVisualSource {
  const doc = resolveSourceDocument(options.document);
  const canPresent = documentCanPresent(doc);
  let element: HTMLVideoElement | null = null;
  let prepared = false;
  let disposed = false;
  let presented: Promise<void> | null = null;
  let detach: (() => void) | null = null;

  const prepare = (): void => {
    if (prepared || disposed || !canPresent) {
      prepared = true;
      return;
    }
    prepared = true;
    try {
      const video = doc.createElement('video');
      video.muted = options.muted !== false;
      video.playsInline = true;
      video.preload = 'auto';
      video.loop = options.loop === true;
      element = video;
      video.src = url;
      try {
        video.load();
      } catch {
        /* 加载调用失败留给 whenPresented 或错误事件处理 */
      }
    } catch {
      element = null;
    }
  };

  const whenPresented = (): Promise<void> => {
    if (disposed || !canPresent) return Promise.resolve();
    if (!prepared) prepare();
    if (presented) return presented;
    const video = element;
    if (!video) return Promise.resolve();
    presented = new Promise<void>((resolve, reject) => {
      let settled = false;
      let frameHandle: number | null = null;
      const cleanup = (): void => {
        video.removeEventListener('error', onError);
        video.removeEventListener('loadeddata', onLoadedData);
        if (frameHandle !== null) {
          try {
            video.cancelVideoFrameCallback?.(frameHandle);
          } catch {
            /* 忽略取消回调异常 */
          }
          frameHandle = null;
        }
        detach = null;
      };
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error === undefined) resolve();
        else reject(error);
      };
      const onLoadedData = (): void => finish();
      const onError = (): void => finish(new Error('场景视频加载失败'));
      const armLoadedData = (): void => {
        if (settled) return;
        if (video.readyState >= 2) {
          finish();
          return;
        }
        video.addEventListener('loadeddata', onLoadedData, { once: true });
      };
      detach = cleanup;
      video.addEventListener('error', onError);
      if (typeof video.requestVideoFrameCallback === 'function') {
        try {
          frameHandle = video.requestVideoFrameCallback(() => {
            frameHandle = null;
            finish();
          });
        } catch {
          frameHandle = null;
        }
        if (frameHandle === null) {
          armLoadedData();
          return;
        }
        // 主动静音预览让首帧真正上屏；自动播放受限时退回 loadeddata 保底
        let playbackStarted = false;
        try {
          const playResult = video.play();
          if (isPromiseLike(playResult)) {
            playbackStarted = true;
            Promise.resolve(playResult).then(undefined, () => {
              armLoadedData();
            });
          }
        } catch {
          playbackStarted = false;
        }
        if (!playbackStarted) armLoadedData();
      } else {
        armLoadedData();
      }
    });
    return presented;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (detach) {
      detach();
      detach = null;
    }
    const video = element;
    element = null;
    if (video) {
      try {
        video.removeAttribute('src');
      } catch {
        /* 忽略释放期异常 */
      }
    }
  };

  const source: SceneVisualSource = { url, kind: 'video', prepare, whenPresented, dispose };
  if (typeof options.durationMs === 'number') {
    return { ...source, durationMs: options.durationMs };
  }
  return source;
}

/** 按形态分派到视频源或静态图源工厂的通用入口。 */
export function createSceneVisualSource(
  url: string,
  options: SceneVisualSourceOptions = {},
): SceneVisualSource {
  if (options.kind === 'video') {
    return createVideoVisualSource(url, options);
  }
  const imageOptions: ImageVisualSourceOptions = {};
  if (options.document !== undefined) imageOptions.document = options.document;
  if (options.durationMs !== undefined) imageOptions.durationMs = options.durationMs;
  if (options.kind === 'layers') imageOptions.kind = 'layers';
  return createImageVisualSource(url, imageOptions);
}
