/**
 * 图片审片与框选批注组件（100%–400% 缩放、拖拽平移、归一化 0..1 选框批注）。
 * 选框统一以相对图片元素 0..1 坐标存储，渲染时按百分比贴在图片容器上，
 * 任意缩放和平移后选框与画面相对位置严格一致。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { clampNumber, isSafeImageSrc, normalizeRegionFromPoints } from "../delivery-logic/format.ts";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import type { Annotation, RegionBox } from "./types.ts";

export interface ImageCreateAnnotationInput {
  readonly kind: "point";
  readonly region: RegionBox;
  readonly body: string;
  readonly mentions?: string[];
}

export interface ImageAnnotatorProps {
  readonly src: string;
  readonly alt?: string;
  readonly annotations?: readonly Annotation[];
  readonly onCreateAnnotation?: (input: ImageCreateAnnotationInput) => Promise<unknown> | unknown;
  readonly compact?: boolean;
  readonly scalePct?: number;
  readonly onScaleChange?: (scalePct: number) => void;
}

interface DragSession {
  readonly mode: "select" | "pan";
  readonly inputMode: "pointer" | "mouse";
  readonly startX: number;
  readonly startY: number;
  readonly originX: number;
  readonly originY: number;
  readonly basePanX: number;
  readonly basePanY: number;
}

const QUICK_REGION_TEXTS = ["袖口纹样改成云雷纹", "此处光影对比再强一些"] as const;

export function ImageAnnotator(props: ImageAnnotatorProps): ReactElement {
  const scalePct = clampNumber(props.scalePct ?? 100, 100, 400);
  const [internalScale, setInternalScale] = useState(scalePct);
  const effectiveScale = props.scalePct !== undefined ? clampNumber(props.scalePct, 100, 400) : internalScale;
  const [mode, setMode] = useState<"select" | "pan">("select");
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [baseSize, setBaseSize] = useState<{ w: number; h: number }>({ w: 720, h: 405 });
  const [draftBox, setDraftBox] = useState<RegionBox | null>(null);
  const [pendingRegion, setPendingRegion] = useState<RegionBox | null>(null);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const { notice, setNotice, error, setError } = useFeedback();
  const [selectedBoxId, setSelectedBoxId] = useState<string | null>(null);

  const imageBoxRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const lastPointerDownRef = useRef<{ t: number; x: number; y: number }>({ t: 0, x: 0, y: 0 });
  const draftBodyRef = useRef(body);
  draftBodyRef.current = body;
  const pendingRef = useRef(pendingRegion);
  pendingRef.current = pendingRegion;

  const factor = effectiveScale / 100;
  const dispW = Math.round(baseSize.w * factor);
  const dispH = Math.round(baseSize.h * factor);

  const applyScale = (next: number): void => {
    const clamped = clampNumber(Math.round(next), 100, 400);
    setInternalScale(clamped);
    props.onScaleChange?.(clamped);
  };

  const readImageRect = useCallback((): { left: number; top: number; width: number; height: number } | null => {
    const el = imageBoxRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }
    // jsdom 等无布局环境下退回按当前显示尺寸推算
    return { left: 0, top: 0, width: dispW || 720, height: dispH || 405 };
  }, [dispW, dispH]);

  const moveDrag = useCallback((clientX: number, clientY: number): void => {
    const d = dragRef.current;
    if (!d) return;
    if (d.mode === "pan") {
      setPan({ x: d.basePanX + (clientX - d.startX), y: d.basePanY + (clientY - d.startY) });
      return;
    }
    const rect = readImageRect();
    if (!rect) return;
    const region = normalizeRegionFromPoints(d.originX, d.originY, clientX, clientY, rect);
    setDraftBox(region);
  }, [readImageRect]);

  const endDrag = useCallback((clientX: number, clientY: number): void => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    if (d.mode === "select") {
      const rect = readImageRect();
      const region = rect ? normalizeRegionFromPoints(d.originX, d.originY, clientX, clientY, rect) : null;
      setDraftBox(null);
      if (region) {
        setPendingRegion(region);
        setInvalid(null);
        setError(null);
      }
    }
  }, [readImageRect]);

  // 拖拽期间挂 window 监听，保证鼠标移出图片外也能连续选框或平移
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onMove = (e: MouseEvent): void => {
      if (!dragRef.current || dragRef.current.inputMode !== "mouse") return;
      moveDrag(e.clientX, e.clientY);
    };
    const onUp = (e: MouseEvent): void => {
      if (!dragRef.current || dragRef.current.inputMode !== "mouse") return;
      endDrag(e.clientX, e.clientY);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [moveDrag, endDrag]);

  const startDrag = (clientX: number, clientY: number, inputMode: "pointer" | "mouse"): void => {
    if (busy) return;
    const rect = readImageRect();
    if (!rect) return;
    setInvalid(null);
    setError(null);
    dragRef.current = {
      mode,
      inputMode,
      startX: clientX,
      startY: clientY,
      originX: clampNumber(clientX, rect.left, rect.left + rect.width),
      originY: clampNumber(clientY, rect.top, rect.top + rect.height),
      basePanX: pan.x,
      basePanY: pan.y,
    };
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    lastPointerDownRef.current = { t: Date.now(), x: e.clientX, y: e.clientY };
    startDrag(e.clientX, e.clientY, "pointer");
  };

  const handleMouseDown = (e: ReactMouseEvent<HTMLDivElement>): void => {
    const last = lastPointerDownRef.current;
    if (Date.now() - last.t < 60 && Math.abs(last.x - e.clientX) < 3 && Math.abs(last.y - e.clientY) < 3) {
      return;
    }
    startDrag(e.clientX, e.clientY, "mouse");
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.inputMode === "pointer") moveDrag(e.clientX, e.clientY);
  };
  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.inputMode === "pointer") endDrag(e.clientX, e.clientY);
  };
  const handleLocalMouseMove = (e: ReactMouseEvent<HTMLDivElement>): void => {
    if (dragRef.current?.inputMode === "mouse") moveDrag(e.clientX, e.clientY);
  };
  const handleLocalMouseUp = (e: ReactMouseEvent<HTMLDivElement>): void => {
    if (dragRef.current?.inputMode === "mouse") endDrag(e.clientX, e.clientY);
  };

  const saveRegionAnnotation = async (): Promise<void> => {
    const region = pendingRef.current;
    const text = draftBodyRef.current.trim();
    if (!region || busy) return;
    if (!text) {
      setInvalid("请先写一句选框修改意见");
      return;
    }
    setBusy(true);
    setInvalid(null);
    setError(null);
    setNotice(null);
    try {
      if (props.onCreateAnnotation) {
        await props.onCreateAnnotation({ kind: "point", region, body: text, mentions: [] });
      }
      setPendingRegion(null);
      setBody("");
      setNotice("批注已保存");
    } catch (err) {
      setError({
        code: "ANNOTATION_SAVE_FAILED",
        message: err instanceof Error ? err.message : "选框批注保存失败，请重试",
      });
    } finally {
      setBusy(false);
    }
  };

  const regionAnnotations = useMemo(
    () => (props.annotations ?? []).filter((a) => a.region && typeof a.region.w === "number"),
    [props.annotations],
  );

  const safeSrc = isSafeImageSrc(props.src) ? props.src : "";

  const boxStyle = (r: RegionBox): CSSProperties => ({
    left: `${(r.x * 100).toFixed(4)}%`,
    top: `${(r.y * 100).toFixed(4)}%`,
    width: `${(r.w * 100).toFixed(4)}%`,
    height: `${(r.h * 100).toFixed(4)}%`,
  });

  return (
    <div className="sf-dl-image-annotator" data-testid="image-annotator" data-scale={effectiveScale} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <div className="sf-dl-subpanel" style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: 4 }}>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            aria-pressed={mode === "select"}
            style={mode === "select" ? { background: "var(--dl-accent-soft)" } : undefined}
            onClick={() => setMode("select")}
            title="拖拽圈选画面区域批注"
          >
            框选批注
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            aria-pressed={mode === "pan"}
            style={mode === "pan" ? { background: "var(--dl-accent-soft)" } : undefined}
            onClick={() => setMode("pan")}
            title="拖拽移动画布查看细节"
          >
            拖拽平移
          </button>
        </div>
        <button type="button" className="sf-btn sf-btn-sm" aria-label="缩小" onClick={() => applyScale(effectiveScale - 50)}>
          −
        </button>
        {[100, 200, 400].map((pct) => (
          <button
            key={pct}
            type="button"
            className="sf-btn sf-btn-sm"
            style={effectiveScale === pct ? { background: "var(--dl-accent-soft)" } : undefined}
            onClick={() => applyScale(pct)}
          >
            {pct}%
          </button>
        ))}
        <button type="button" className="sf-btn sf-btn-sm" aria-label="放大" onClick={() => applyScale(effectiveScale + 50)}>
          ＋
        </button>
        <span className="sf-dl-muted sf-dl-mono" data-testid="image-scale-label">{effectiveScale}%</span>
        <button
          type="button"
          className="sf-btn sf-btn-sm"
          onClick={() => {
            setPan({ x: 0, y: 0 });
            applyScale(100);
          }}
        >
          重置视图
        </button>
      </div>

      <div
        data-testid="image-stage-viewport"
        style={{
          position: "relative",
          height: props.compact ? 210 : 390,
          overflow: "hidden",
          borderRadius: 8,
          border: "1px solid var(--dl-border)",
          background: "var(--dl-stage)",
          touchAction: "none",
        }}
      >
        <div
          style={{
            display: "inline-block",
            padding: 20,
            transform: `translate(${pan.x}px, ${pan.y}px)`,
            transformOrigin: "0 0",
          }}
        >
          <div
            ref={imageBoxRef}
            data-testid="image-canvas-box"
            style={{
              position: "relative",
              width: dispW,
              height: dispH,
              lineHeight: 0,
              cursor: mode === "select" ? "crosshair" : "grab",
              userSelect: "none",
              boxShadow: "0 4px 18px rgba(0,0,0,0.28)",
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onMouseDown={handleMouseDown}
            onMouseMove={handleLocalMouseMove}
            onMouseUp={handleLocalMouseUp}
          >
            {safeSrc ? (
              <img
                src={safeSrc}
                alt={props.alt ?? "审片图片"}
                draggable={false}
                data-testid="annotated-image"
                style={{ width: "100%", height: "100%", display: "block", objectFit: "contain", pointerEvents: "none" }}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setBaseSize({ w: 720, h: Math.round((720 * img.naturalHeight) / img.naturalWidth) });
                  }
                }}
              />
            ) : (
              <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--dl-ink-2, #cbd5e1)", fontSize: 15 }}>
                图片地址不在安全白名单内，已停止加载
              </div>
            )}

            {/* 已保存的选框层：百分比定位随图片同步缩放平移 */}
            <div style={{ position: "absolute", inset: 0, pointerEvents: "none", overflow: "hidden" }}>
              {regionAnnotations.map((a) => (
                <div
                  key={a.annotationId}
                  className="sf-dl-region-box"
                  data-testid={`region-box-${a.annotationId}`}
                  data-annotation-id={a.annotationId}
                  data-active={selectedBoxId === a.annotationId ? "true" : "false"}
                  data-region-x={String(a.region!.x)}
                  data-region-y={String(a.region!.y)}
                  data-region-w={String(a.region!.w)}
                  data-region-h={String(a.region!.h)}
                  title={a.body}
                  style={{ ...boxStyle(a.region!), pointerEvents: "auto" }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedBoxId(a.annotationId);
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                />
              ))}
              {pendingRegion ? (
                <div
                  className="sf-dl-region-box"
                  data-testid="pending-region-box"
                  data-region-x={String(pendingRegion.x)}
                  data-region-y={String(pendingRegion.y)}
                  data-region-w={String(pendingRegion.w)}
                  data-region-h={String(pendingRegion.h)}
                  data-active="true"
                  style={{ ...boxStyle(pendingRegion), pointerEvents: "none" }}
                />
              ) : null}
              {draftBox ? (
                <div
                  className="sf-dl-region-box"
                  data-testid="draft-region-box"
                  data-active="true"
                  style={{ ...boxStyle(draftBox), pointerEvents: "none" }}
                />
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {pendingRegion ? (
        <div className="sf-dl-subpanel" data-testid="image-region-form" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
          <div className="sf-dl-muted">
            已圈选画面区域（宽 {(pendingRegion.w * 100).toFixed(1)}% × 高 {(pendingRegion.h * 100).toFixed(1)}%）
          </div>
          <textarea
            className="sf-dl-textarea"
            aria-label="选框批注意见"
            placeholder="例如：袖口纹样改成云雷纹"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            style={{ minHeight: 72, outline: "none" }}
          />
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {QUICK_REGION_TEXTS.map((phrase) => (
              <button key={phrase} type="button" className="sf-dl-chip" onClick={() => setBody(phrase)}>
                {phrase}
              </button>
            ))}
          </div>
          {invalid ? <div className="sf-dl-notice-err" role="alert">{invalid}</div> : null}
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button
              type="button"
              className="sf-btn"
              onClick={() => {
                setPendingRegion(null);
                setBody("");
                setInvalid(null);
                setError(null);
              }}
            >
              取消选框
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              data-testid="save-region-annotation"
              disabled={busy}
              onClick={() => void saveRegionAnnotation()}
            >
              保存批注
            </button>
          </div>
        </div>
      ) : (
        <div className="sf-dl-muted">提示：保持「框选批注」模式直接在图片上拖拽即可圈选修改区域；切换到「拖拽平移」可移动放大后的画布。</div>
      )}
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
