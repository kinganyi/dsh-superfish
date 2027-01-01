/**
 * 视频审片预览：HTML5 `<video controls>`、时间码显示、精确时间定位、当前帧批注高亮与时间点意见输入。
 */
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { clampNumber, formatTimecode, isAnnotationActiveAt, mentionNameFromToken, parseTimeInput } from "../delivery-logic/format.ts";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import type { Annotation } from "./types.ts";

export interface VideoCreateAnnotationInput {
  readonly kind: "time";
  readonly startSec: number;
  readonly body: string;
  readonly mentions: string[];
}

export interface VideoAnnotatorProps {
  readonly src: string;
  readonly poster?: string;
  readonly videoRef: RefObject<HTMLVideoElement | null>;
  readonly currentSec: number;
  readonly onCurrentSecChange: (sec: number) => void;
  readonly annotations: readonly Annotation[];
  readonly onCreateAnnotation: (input: VideoCreateAnnotationInput) => Promise<unknown> | unknown;
  readonly compact?: boolean;
}

const PRESET_TIME_TEXTS = [
  "这里人声被配乐盖住，把人声拉高 3dB",
  "这段镜头停留稍长，节奏再紧凑些",
  "开场黑场太久，提前露出人物",
] as const;

const MENTION_PRESETS = ["@混音负责人", "@剪辑伙伴"] as const;

/** 跳转视频到指定秒并暂停（安全包裹 jsdom 或自动播放限制）。 */
export function seekAndPauseVideo(video: HTMLVideoElement | null, sec: number): void {
  if (!video) return;
  try {
    video.currentTime = Math.max(0, sec);
  } catch {
    // 某些浏览器在未加载元数据时拒绝写入，忽略即可继续同步 UI 状态
  }
  try {
    video.pause();
  } catch {
    // jsdom 未实现播放控制时不向外抛错
  }
}

export function VideoAnnotator(props: VideoAnnotatorProps): ReactElement {
  const [duration, setDuration] = useState(42);
  const [timeText, setTimeText] = useState(formatTimecode(props.currentSec));
  const [formOpen, setFormOpen] = useState(false);
  const [capturedSec, setCapturedSec] = useState(props.currentSec);
  const [draft, setDraft] = useState("");
  const [mentions, setMentions] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const { notice, setNotice, error, setError } = useFeedback();
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTimeText(formatTimecode(props.currentSec));
  }, [props.currentSec]);

  const seekTo = (sec: number, pauseAfter = false): void => {
    const safe = clampNumber(sec, 0, Math.max(duration, sec, 0));
    const v = props.videoRef.current;
    if (v) {
      try {
        v.currentTime = safe;
      } catch {
        // ignore write failure in non-media environments
      }
      if (pauseAfter) {
        try {
          v.pause();
        } catch {
          // ignore
        }
      }
    }
    props.onCurrentSecChange(safe);
  };

  const commitTimeInput = (): void => {
    const parsed = parseTimeInput(timeText);
    if (parsed === null) {
      setTimeText(formatTimecode(props.currentSec));
      return;
    }
    seekTo(parsed, false);
    setTimeText(formatTimecode(parsed));
  };

  const handleTimeInputKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitTimeInput();
    }
  };

  const openCommentForm = (): void => {
    // 审美选项 C 推荐默认：点开瞬间自动挂当前暂停帧
    const liveSec = props.videoRef.current?.currentTime;
    const sec = typeof liveSec === "number" && Number.isFinite(liveSec) && liveSec > 0 ? liveSec : props.currentSec;
    setCapturedSec(Math.round(sec * 10) / 10);
    setFormOpen(true);
    setInvalid(null);
    setError(null);
  };

  const toggleMention = (token: string): void => {
    const name = mentionNameFromToken(token);
    setMentions((prev) => {
      const has = prev.includes(name);
      const next = has ? prev.filter((m) => m !== name) : [...prev, name];
      if (!has && !draft.includes(token)) {
        setDraft((d) => (d ? `${d.trim()} ${token}` : `${token} `));
      }
      return next;
    });
  };

  const handleSave = async (): Promise<void> => {
    const text = draft.trim();
    if (!text) {
      setInvalid("请先写下这条时间点的意见");
      return;
    }
    if (busy) return;
    setBusy(true);
    setInvalid(null);
    setError(null);
    setNotice(null);
    try {
      // 同步把该时间点定位到播放器，确保画面帧与批注秒数一致
      seekTo(capturedSec, false);
      await props.onCreateAnnotation({
        kind: "time",
        startSec: capturedSec,
        body: text,
        mentions,
      });
      setDraft("");
      setMentions([]);
      setFormOpen(false);
      setNotice("批注已保存");
    } catch (err) {
      setError({
        code: "ANNOTATION_SAVE_FAILED",
        message: err instanceof Error ? err.message : "批注保存失败，请稍后重试",
      });
    } finally {
      setBusy(false);
    }
  };

  const timedAnnotations = props.annotations.filter((a) => typeof a.startSec === "number");
  const activeAnnotations = props.annotations.filter((a) => isAnnotationActiveAt(a, props.currentSec));

  return (
    <div className="sf-dl-video-annotator" data-testid="video-annotator" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <video
        ref={props.videoRef}
        controls
        preload="metadata"
        src={props.src}
        poster={props.poster}
        data-testid="reader-video"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onTimeUpdate={(e) => props.onCurrentSecChange(e.currentTarget.currentTime || 0)}
        onSeeked={(e) => props.onCurrentSecChange(e.currentTarget.currentTime || 0)}
        style={{
          width: "100%",
          maxHeight: props.compact ? 220 : 420,
          background: "#000",
          borderRadius: 8,
          display: "block",
        }}
      />

      <div className="sf-dl-subpanel" style={{ padding: "8px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <span className="sf-dl-mono" data-testid="video-current-time" style={{ fontSize: 15, fontWeight: 600, minWidth: 56 }}>
            {formatTimecode(props.currentSec)}
          </span>
          <input
            type="range"
            aria-label="播放进度"
            data-testid="video-seek-slider"
            min={0}
            max={duration}
            step={0.1}
            value={clampNumber(props.currentSec, 0, duration)}
            onChange={(e) => seekTo(Number(e.target.value), false)}
            style={{ flex: "1 1 120px", accentColor: "var(--sf-btn-primary-bg, var(--dl-accent))" }}
          />
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 15 }} className="sf-dl-muted">
            定位到
            <input
              ref={inputRef}
              type="text"
              className="sf-dl-input sf-dl-mono"
              aria-label="精确时间"
              data-testid="video-time-input"
              value={timeText}
              onChange={(e) => setTimeText(e.target.value)}
              onKeyDown={handleTimeInputKey}
              style={{ width: 96, padding: "0 8px", fontSize: 15, height: 32, minHeight: 32, outline: "none" }}
            />
          </label>
          <button type="button" className="sf-btn sf-btn-sm" data-testid="apply-video-time" onClick={commitTimeInput}>
            跳转
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            data-testid="comment-at-time"
            aria-expanded={formOpen}
            onClick={() => (formOpen ? setFormOpen(false) : openCommentForm())}
          >
            在此刻留意见
          </button>
        </div>

        {timedAnnotations.length > 0 ? (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <span className="sf-dl-muted">时间点锚点：</span>
            {timedAnnotations.map((a) => {
              const active = isAnnotationActiveAt(a, props.currentSec);
              return (
                <button
                  key={a.annotationId}
                  type="button"
                  className="sf-btn sf-btn-sm"
                  data-testid={`timeline-marker-${a.annotationId}`}
                  data-active={active ? "true" : "false"}
                  style={active ? { background: "var(--dl-accent-soft)", borderColor: "var(--sf-btn-primary-bg, var(--dl-accent))" } : undefined}
                  title={a.body}
                  onClick={() => seekTo(a.startSec ?? 0, true)}
                >
                  <span className="sf-dl-mono">
                    {typeof a.endSec === "number"
                      ? `${formatTimecode(a.startSec ?? 0)}–${formatTimecode(a.endSec)}`
                      : formatTimecode(a.startSec ?? 0)}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        {activeAnnotations.length > 0 ? (
          <div className="sf-dl-notice-ok" data-testid="active-time-annotations" style={{ padding: "8px 12px", fontSize: 15 }}>
            当前画面命中批注：{activeAnnotations.map((a) => a.body).join("；")}
          </div>
        ) : null}

        {formOpen ? (
          <div data-testid="time-annotation-form" style={{ display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--dl-border)", paddingTop: 12 }}>
            <div style={{ fontSize: 15, fontWeight: 600 }}>
              时间点批注 · <span className="sf-dl-mono" data-testid="annotation-anchor-time">{formatTimecode(capturedSec)}</span>
            </div>
            <textarea
              className="sf-dl-textarea"
              aria-label="批注意见内容"
              placeholder="例如：这里人声被配乐盖住，把人声拉高 3dB"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              style={{ minHeight: 72, outline: "none" }}
            />
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {PRESET_TIME_TEXTS.map((t) => (
                <button key={t} type="button" className="sf-dl-chip" onClick={() => setDraft(t)}>
                  {t}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <span className="sf-dl-muted">提及伙伴：</span>
              {MENTION_PRESETS.map((m) => {
                const name = mentionNameFromToken(m);
                const selected = mentions.includes(name);
                return (
                  <button
                    key={m}
                    type="button"
                    className="sf-dl-chip"
                    aria-pressed={selected}
                    style={selected ? { background: "var(--dl-accent-soft)", borderColor: "var(--sf-btn-primary-bg, var(--dl-accent))" } : undefined}
                    data-testid={`mention-chip-${name}`}
                    onClick={() => toggleMention(m)}
                  >
                    {m}
                  </button>
                );
              })}
            </div>
            {invalid ? <div className="sf-dl-notice-err" role="alert">{invalid}</div> : null}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button
                type="button"
                className="sf-btn"
                onClick={() => {
                  setFormOpen(false);
                  setInvalid(null);
                  setError(null);
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="sf-btn sf-btn-primary"
                data-testid="save-time-annotation"
                disabled={busy}
                onClick={() => void handleSave()}
              >
                保存批注
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {notice ? <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} /> : null}
      {error ? (
        <Feedback
          key={error.code + error.message}
          tone="danger"
          code={error.code}
          message={error.message}
          onDismiss={() => setError(null)}
        />
      ) : null}
    </div>
  );
}
