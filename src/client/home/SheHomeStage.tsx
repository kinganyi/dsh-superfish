/**
 * 「超级肥鱼」立绘舞台（`src/client/home/SheHomeStage.tsx`）。
 *
 * - 固定只挂载并循环播放一段待机视频 `HOME_STAGE_VISUALS.idle.videoUrl`；
 *   点击人物、发送消息或传入不同 `state` 都不会切换视频或播放片段；
 * - 铺满右侧圆角舞台容器，`object-fit: cover` 等比缩放铺满、不拉伸不留白、焦点偏上护住主体；
 * - 不渲染右上角提示、状态徽章、底部气泡或「非模型生成」等浮层文字；
 * - `isActive === false` / 页面隐藏时暂停；减弱动效或视频失败时回退静态立绘。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { usePrefersReducedMotion } from "../components/ui/motion.tsx";
import { HOME_STAGE_VISUALS, type HomeReactionName } from "./homeModel.ts";

export interface SheHomeStageProps {
  /** 保留类型兼容；舞台内部忽略反应状态，始终使用待机循环。 */
  readonly state?: HomeReactionName;
  readonly isActive?: boolean;
  readonly reducedMotion?: boolean;
  /** 保留类型兼容；舞台点击不再触发招呼或切换视频。 */
  readonly onGreet?: () => void;
  readonly onReactionEnded?: () => void;
}

/** True when play() rejection is an interruption/autoplay policy rather than media damage. */
export function isPlaybackInterruption(err: unknown, video: HTMLVideoElement): boolean {
  if (video.error) return false;
  if (!err || typeof err !== "object") return false;
  const name = (err as { readonly name?: unknown }).name;
  if (name === "AbortError" || name === "NotAllowedError") return true;
  const message = (err as { readonly message?: unknown }).message;
  return typeof message === "string" && /interrupted by|playback was aborted|pause\(\)/i.test(message);
}

export function SheHomeStage(props: SheHomeStageProps): ReactElement {
  const isActive = props.isActive !== false;
  const systemReduced = usePrefersReducedMotion();
  const reduced = props.reducedMotion === true || (props.reducedMotion !== false && systemReduced);
  const visual = HOME_STAGE_VISUALS.idle;

  const [failed, setFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const pauseVideo = useCallback((): void => {
    const video = videoRef.current;
    if (!video || typeof video.pause !== "function") return;
    try { video.pause(); } catch { /* ignore */ }
  }, []);

  const playVideo = useCallback((): void => {
    const video = videoRef.current;
    if (!video || typeof video.play !== "function") return;
    try { video.muted = true; } catch { /* muted may be read-only in restricted envs */ }
    try {
      const result = video.play();
      if (result && typeof result.catch === "function") {
        result.catch((err: unknown) => {
          if (isPlaybackInterruption(err, video)) return;
          setFailed(true);
        });
      }
    } catch (err) {
      if (!isPlaybackInterruption(err, video)) setFailed(true);
    }
  }, []);

  useEffect(() => {
    if (reduced || failed) {
      pauseVideo();
      return undefined;
    }
    const syncPlayback = (): void => {
      const hidden = typeof document !== "undefined" && document.hidden === true;
      if (!isActive || hidden) pauseVideo();
      else playVideo();
    };
    syncPlayback();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", syncPlayback);
      return () => document.removeEventListener("visibilitychange", syncPlayback);
    }
    return undefined;
  }, [failed, isActive, pauseVideo, playVideo, reduced]);

  const showStatic = reduced || failed;

  return (
    <div
      className="she-stage-card"
      data-testid="she-home-stage"
      data-stage-state="idle"
      data-video-fallback={failed && !reduced ? "true" : "false"}
      data-video-mode={showStatic ? "static" : "video"}
      data-reduced-motion={reduced ? "true" : "false"}
    >
      {showStatic ? (
        <img
          className="she-stage-media she-stage-portrait"
          src={visual.portraitUrl}
          alt="超级肥鱼立绘"
          data-testid="she-home-stage-static"
          draggable={false}
        />
      ) : (
        <video
          ref={videoRef}
          className="she-stage-media she-stage-video is-visible"
          data-testid="she-home-stage-video-idle"
          data-video-state="idle"
          src={visual.videoUrl}
          poster={visual.posterUrl}
          autoPlay
          loop
          muted
          playsInline
          preload="auto"
          aria-label="超级肥鱼待机立绘"
          onError={() => setFailed(true)}
        />
      )}
    </div>
  );
}
