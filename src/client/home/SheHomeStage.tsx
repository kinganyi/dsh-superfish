/**
 * 「超级肥鱼」可互动立绘舞台组件（`src/client/home/SheHomeStage.tsx`）。
 *
 * 无跳变三段视频（待机循环 / 微笑招呼 / 倾听）：
 * - 三个 `<video>` 常驻挂载（idle / greeting / listening 各一），切换状态只改可见层与播放，
 *   不再用 `key` 销毁重建旧视频，也不在视频像素盒上做任何缩放动画；
 * - 旧可见层在新层触发 `onPlaying` 之前一直保持可见；新层 `onPlaying` 后才淡入，
 *   旧层再在 300ms 后淡出 —— 不出现「静态海报 → 视频首帧」的构图跳变；
 * - 三段素材与海报都放进同一个 786:1178 等比框（`object-fit: contain`），九成以上画幅
 *   不再被 `cover` 横切放大；
 * - `isActive === false` 或页面隐藏时暂停播放；`prefers-reduced-motion`、显式 `reducedMotion`
 *   或视频失败时降级为静态立绘（同样在等比框内展示）；
 * - 光尘与背景微光仍遵守减弱动效，全部归零。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { usePrefersReducedMotion } from "../components/ui/motion.tsx";
import {
  HOME_STAGE_BACKGROUND_URL,
  HOME_VIDEO_URLS,
  HOME_COPY,
  resolveHomeStageVisual,
  type HomeReactionName,
} from "./homeModel.ts";

export interface SheHomeStageProps {
  readonly state: HomeReactionName;
  readonly isActive?: boolean;
  /** 显式覆盖系统减弱动效偏好（`true` 强制静态；`false` 忽略系统偏好）。 */
  readonly reducedMotion?: boolean;
  readonly onGreet?: () => void;
  readonly onReactionEnded?: () => void;
}

const STAGES: readonly HomeReactionName[] = ["idle", "greeting", "listening"];
const CROSSFADE_MS = 300;

const DUST_DOTS: readonly { readonly left: string; readonly top: string; readonly delay: string; readonly size: string }[] = [
  { left: "58%", top: "34%", delay: "0s", size: "6px" },
  { left: "72%", top: "58%", delay: "-2.4s", size: "5px" },
  { left: "86%", top: "26%", delay: "-4.1s", size: "7px" },
  { left: "64%", top: "70%", delay: "-1.2s", size: "4px" },
];

type StageReadiness = Readonly<Record<HomeReactionName, boolean>>;

const NONE_READY: StageReadiness = { idle: false, greeting: false, listening: false };

/**
 * 判断 play() 拒绝是否为「非媒体损坏」中断：
 * - 已有真实 MediaError（video.error 非空）时一律按真实失败处理；
 * - 切页/隐藏 pause() 打断在途 play() 的 AbortError（含规范中断文案）不计失败；
 * - 自动播放策略 NotAllowedError 同样非文件损坏（后续手势可恢复播放）。
 */
export function isPlaybackInterruption(err: unknown, video: HTMLVideoElement): boolean {
  if (video.error) return false;
  if (!err || typeof err !== "object") return false;
  const name = (err as { readonly name?: unknown }).name;
  if (name === "AbortError" || name === "NotAllowedError") return true;
  const message = (err as { readonly message?: unknown }).message;
  return typeof message === "string" && /interrupted by|playback was aborted|pause\(\)/i.test(message);
}

export function SheHomeStage(props: SheHomeStageProps): ReactElement {
  const state = props.state;
  const isActive = props.isActive !== false;
  const visual = resolveHomeStageVisual(state);
  const systemReduced = usePrefersReducedMotion();
  const reduced = props.reducedMotion === true || (props.reducedMotion !== false && systemReduced);

  const [ready, setReady] = useState<StageReadiness>(NONE_READY);
  const [failed, setFailed] = useState<StageReadiness>(NONE_READY);
  const [displayed, setDisplayed] = useState<HomeReactionName>("idle");
  const [visibleSet, setVisibleSet] = useState<ReadonlySet<HomeReactionName>>(() => new Set<HomeReactionName>());
  const [tilt, setTilt] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const videoRefs = useRef<Record<HomeReactionName, HTMLVideoElement | null>>({
    idle: null,
    greeting: null,
    listening: null,
  });
  const stateRef = useRef<HomeReactionName>(state);
  stateRef.current = state;
  const failedRef = useRef<StageReadiness>(failed);
  failedRef.current = failed;

  const allFailed = failed.idle && failed.greeting && failed.listening;
  const useVideos = !reduced && !allFailed;
  const videoBroken = !reduced && failed[state];

  const markFailed = useCallback((name: HomeReactionName): void => {
    setFailed((prev) => (prev[name] ? prev : { ...prev, [name]: true }));
  }, []);

  const markReady = useCallback((name: HomeReactionName): void => {
    setReady((prev) => (prev[name] ? prev : { ...prev, [name]: true }));
    // 只有当前目标层真正开始播放（onPlaying）才允许显示；旧层在此之前保持可见。
    if (stateRef.current === name) setDisplayed(name);
  }, []);

  const tryPlay = useCallback((name: HomeReactionName): void => {
    const video = videoRefs.current[name];
    if (!video || typeof video.play !== "function") return;
    try {
      video.muted = true;
    } catch {
      /* 某些受限环境 muted 只读 */
    }
    try {
      const result = video.play();
      if (result && typeof result.catch === "function") {
        result.catch((err: unknown) => {
          // 切页/暂停打断在途 play() 的 AbortError 不是媒体损坏，不锁死降级，切回后可恢复播放；
          // 真实解码/网络媒体错误（video.error 非空或 NotSupportedError 等）仍如实降级。
          if (isPlaybackInterruption(err, video)) return;
          markFailed(name);
        });
      }
    } catch (err) {
      if (!isPlaybackInterruption(err, video)) markFailed(name);
    }
  }, [markFailed]);

  const pause = useCallback((name: HomeReactionName): void => {
    const video = videoRefs.current[name];
    if (!video || typeof video.pause !== "function") return;
    try {
      video.pause();
    } catch {
      /* 暂停失败不影响静态海报呈现 */
    }
  }, []);

  // 目标层切换：反应视频从 0 秒起播；待机层常驻循环，切回时无需重载。
  useEffect(() => {
    if (reduced) return;
    const video = videoRefs.current[state];
    if (!video || failedRef.current[state]) return;
    if (state !== "idle") {
      try {
        video.currentTime = 0;
      } catch {
        /* jsdom / 受限环境不支持 seek，不影响播放 */
      }
    }
    tryPlay(state);
  }, [reduced, state, tryPlay]);

  // 播放 / 暂停总控：idle 与当前目标层保持播放，其余反应层在不可见时暂停。
  useEffect(() => {
    if (reduced) return;
    const hidden = typeof document !== "undefined" && document.hidden === true;
    for (const name of STAGES) {
      if (failed[name]) {
        pause(name);
        continue;
      }
      if (!isActive || hidden) {
        pause(name);
        continue;
      }
      if (name === "idle" || name === state) {
        tryPlay(name);
      } else if (!visibleSet.has(name)) {
        pause(name);
      }
    }
  }, [failed, isActive, pause, reduced, state, tryPlay, visibleSet]);

  // 切回待机：idle 已就绪时直接交叉淡回；idle 失败时展示静态立绘（仍等比同框）。
  useEffect(() => {
    if (state !== "idle") return;
    if (ready.idle || failed.idle || reduced) setDisplayed("idle");
  }, [failed.idle, ready.idle, reduced, state]);

  // 可见层集合：新层加入，旧层保留 300ms 供新层淡入后再淡出，避免交叉时透明叠加闪底。
  useEffect(() => {
    if (reduced) return;
    if (!ready[displayed]) return undefined;
    setVisibleSet((prev) => {
      if (prev.has(displayed) && prev.size === 1) return prev;
      const next = new Set<HomeReactionName>(prev);
      next.add(displayed);
      return next;
    });
    const timer = window.setTimeout(() => {
      setVisibleSet(new Set<HomeReactionName>([displayed]));
    }, CROSSFADE_MS);
    return () => window.clearTimeout(timer);
  }, [displayed, ready, reduced]);

  // 页面可见性变化时同步播放状态。
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const onVisibilityChange = (): void => {
      if (document.hidden) {
        for (const name of STAGES) pause(name);
      } else if (isActive && !reduced) {
        for (const name of STAGES) {
          if (name === "idle" || name === state) tryPlay(name);
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [isActive, pause, reduced, state, tryPlay]);

  // 减弱动效时立刻归零视差（连残留位移也不保留）。
  useEffect(() => {
    if (!reduced) return;
    setTilt((prev) => (prev.x === 0 && prev.y === 0 ? prev : { x: 0, y: 0 }));
  }, [reduced]);

  // 减少动效开启时停掉全部视频，关闭后重新按当前状态播放。
  useEffect(() => {
    if (!reduced) return;
    for (const name of STAGES) pause(name);
  }, [pause, reduced]);

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (reduced || event.pointerType === "touch" || event.pointerType === "pen") return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width - 0.5) * 2));
    const ny = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height - 0.5) * 2));
    const nextX = Math.round(nx * 3 * 10) / 10;
    const nextY = Math.round(ny * 3 * 10) / 10;
    setTilt((prev) => (prev.x === nextX && prev.y === nextY ? prev : { x: nextX, y: nextY }));
  };

  const resetTilt = (): void => {
    setTilt((prev) => (prev.x === 0 && prev.y === 0 ? prev : { x: 0, y: 0 }));
  };

  const tiltX = reduced ? 0 : tilt.x;
  const tiltY = reduced ? 0 : tilt.y;
  const rootStyle = {
    "--she-tilt-x": `${tiltX}px`,
    "--she-tilt-y": `${tiltY}px`,
  } as CSSProperties;

  const fallbackStatic = reduced || allFailed;

  return (
    <div
      className="she-stage-card"
      data-testid="she-home-stage"
      data-stage-state={state}
      data-stage-displayed={displayed}
      data-reduced-motion={reduced ? "true" : "false"}
      data-video-fallback={videoBroken || allFailed ? "true" : "false"}
      data-video-mode={useVideos ? "layered" : "static"}
      style={rootStyle}
      onPointerMove={onPointerMove}
      onPointerLeave={resetTilt}
      onPointerCancel={resetTilt}
    >
      <div
        className="she-stage-bg"
        aria-hidden="true"
        style={{ backgroundImage: `url("${HOME_STAGE_BACKGROUND_URL}")` }}
      />
      <div className="she-stage-mist" aria-hidden="true" />

      {fallbackStatic ? (
        <img
          className="she-stage-media she-stage-portrait"
          src={visual.portraitUrl}
          alt="超级肥鱼立绘"
          data-testid="she-home-stage-static"
          draggable={false}
        />
      ) : (
        <>
          {ready[displayed] ? null : (
            <img
              className="she-stage-media she-stage-poster"
              src={resolveHomeStageVisual(displayed).posterUrl}
              alt=""
              aria-hidden="true"
              data-testid="she-home-stage-poster"
              draggable={false}
            />
          )}
          <div className="she-stage-videos" data-testid="she-home-stage-videos">
            {STAGES.map((name) => {
              const layerVisual = resolveHomeStageVisual(name);
              const isVisible = !reduced && !failed[name] && visibleSet.has(name);
              return (
                <video
                  key={name}
                  ref={(node) => {
                    videoRefs.current[name] = node;
                  }}
                  className={`she-stage-media she-stage-video${isVisible ? " is-visible" : ""}`}
                  data-testid={`she-home-stage-video-${name}`}
                  data-video-state={name}
                  data-visible={isVisible ? "true" : "false"}
                  data-ready={ready[name] ? "true" : "false"}
                  src={HOME_VIDEO_URLS[name]}
                  poster={layerVisual.posterUrl}
                  muted
                  playsInline
                  autoPlay={name === "idle"}
                  loop={name === "idle"}
                  preload="auto"
                  aria-label={`超级肥鱼：${layerVisual.label}`}
                  aria-hidden={isVisible ? undefined : true}
                  onPlaying={() => markReady(name)}
                  onCanPlay={() => {
                    // 只标记就绪，不越过 onPlaying 提前切换显示层。
                  }}
                  onError={() => markFailed(name)}
                  onEnded={() => {
                    if (name === stateRef.current && stateRef.current !== "idle") props.onReactionEnded?.();
                  }}
                />
              );
            })}
          </div>
        </>
      )}

      <button
        type="button"
        className="she-stage-hit"
        aria-label="和她打个招呼"
        data-testid="she-home-stage-hit"
        onClick={() => props.onGreet?.()}
      />
      <span className="she-stage-glow" aria-hidden="true" />
      {!reduced ? (
        <div className="she-dust-layer" aria-hidden="true">
          {DUST_DOTS.map((dot, index) => (
            <span
              key={index}
              className="she-dust"
              style={{
                left: dot.left,
                top: dot.top,
                width: dot.size,
                height: dot.size,
                animationDelay: dot.delay,
              }}
            />
          ))}
        </div>
      ) : null}
      <div className="she-stage-top">
        <span className="she-stage-chip">
          <span className="she-stage-dot" data-tone={state} aria-hidden="true" />
          {visual.label}
        </span>
        <span className="she-stage-hint">{HOME_COPY.stageHint}</span>
      </div>
      <div className="she-stage-bottom">
        {reduced ? (
          <span className="she-stage-note" data-testid="she-home-stage-reduced-note">
            {HOME_COPY.reducedMotionNote}
          </span>
        ) : null}
        {videoBroken ? (
          <span className="she-stage-note" data-testid="she-home-stage-fallback-note">
            {HOME_COPY.fallbackNote}
          </span>
        ) : null}
        {visual.bubble ? (
          <div
            className="she-stage-bubble"
            data-tone={visual.bubble.tone}
            data-testid="she-home-stage-bubble"
          >
            <p className="she-stage-bubble-text">{visual.bubble.text}</p>
            <p className="she-stage-bubble-tag">{visual.bubble.tag}</p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
