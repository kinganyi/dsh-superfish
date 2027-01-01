/**
 * 角色存在舞台（Presence Stage）的公共类型与规格清洗工具。
 * 这一层只描述图层源、过渡节拍和图层规格，不依赖 React、路由或后端模块；
 * 立绘、场景插画、视频源都可以用同一种方式接入。
 */

/** 图层源的呈现形态；缺省按静态图处理。 */
export type SceneVisualKind = 'still' | 'layers' | 'video';

/** 可被过渡状态机调度的图层源抽象。 */
export interface SceneVisualSource {
  /** 资源地址，一律使用 URL 字符串（相对路径、http(s) 或 blob 均可）。 */
  readonly url: string;
  /** 呈现形态；缺省按静态图处理。 */
  readonly kind?: SceneVisualKind;
  /** 自然时长（毫秒）；视频或限时动效用它收紧换底层页面的时机。 */
  readonly durationMs?: number;
  /** 开始准备资源（加载、解码），可重复调用，应当幂等。 */
  prepare(): void | Promise<void>;
  /** 等到资源首帧或首层确实可以呈现上屏。 */
  whenPresented(): Promise<void>;
  /** 释放加载中的资源与监听。 */
  dispose(): void;
}

/** 计时器句柄，由注入的计时器实现自行解释。 */
export type TimerHandle = unknown;

/** 可注入的计时器驱动，测试里可替换成手动推进的假时钟。 */
export interface TimerDriver {
  setTimer?: (callback: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}

/** 过渡状态机对外抛出的节拍事件类型。 */
export type SceneTransitionEventType =
  | 'leaving'
  | 'start'
  | 'swap'
  | 'enter'
  | 'fade'
  | 'done'
  | 'fallback'
  | 'direct';

/** 过渡事件；fallback 附带触发原因（交接超时或源异常）。 */
export interface SceneTransitionEvent {
  readonly type: SceneTransitionEventType;
  readonly from: string | null;
  readonly to: string;
  readonly reason?: 'handoff-timeout' | 'error';
}

/** 过渡执行阶段；空闲时为 idle，进行中依次经过若干阶段。 */
export type SceneTransitionPhase = 'idle' | 'leaving' | 'active' | 'handoff' | 'fading';

/** 过渡源或目标源异常时传给 onError 的上下文。 */
export interface SceneTransitionFailureContext {
  readonly from: string | null;
  readonly to: string;
}

/** 待机小动作调度器的状态。 */
export type AmbientSchedulerState = 'idle' | 'action';

/** 舞台图层规格：立绘或插画、差分、背景都只给 URL，不接受内联图片数据。 */
export interface PresenceLayerSpec {
  /** 主体立绘或场景插画地址。 */
  readonly illustrationUrl: string;
  /** 可选差分立绘地址（表情、姿态等）。 */
  readonly variantUrl?: string;
  /** 可选背景图地址。 */
  readonly backgroundUrl?: string;
  /** 图层不透明度，范围 0~1。 */
  readonly opacity: number;
  /** 光效强度，范围 0~1，0 表示关闭。 */
  readonly glowIntensity: number;
  /** 减少动效时展示的静态说明文字。 */
  readonly reducedMotionNote: string;
}

function clampUnit(value: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/**
 * 校验并清洗一个素材 URL：只接受外部 URL 字符串（相对路径、http(s)、blob 等），
 * 内联数据地址直接拒绝，避免把图片或视频字节塞进代码。
 */
export function assertPresenceAssetUrl(url: string, label: string): string {
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed) throw new Error(`${label}不能为空`);
  if (/^\s*data:/i.test(trimmed)) throw new Error(`${label}必须使用 URL 资源，不接受内联数据`);
  return trimmed;
}

/**
 * 规范化舞台图层规格：校验各 URL、去掉首尾空白，并把不透明度与光效强度夹到 0~1。
 * 未提供的可选地址保持“没有该属性”，便于调用方按存在与否决定是否渲染。
 */
export function normalizePresenceLayerSpec(spec: PresenceLayerSpec): PresenceLayerSpec {
  const illustrationUrl = assertPresenceAssetUrl(spec.illustrationUrl, '插画地址');
  const variantUrl = spec.variantUrl === undefined || spec.variantUrl.trim() === ''
    ? undefined
    : assertPresenceAssetUrl(spec.variantUrl, '差分地址');
  const backgroundUrl = spec.backgroundUrl === undefined || spec.backgroundUrl.trim() === ''
    ? undefined
    : assertPresenceAssetUrl(spec.backgroundUrl, '背景地址');
  const reducedMotionNote = typeof spec.reducedMotionNote === 'string' ? spec.reducedMotionNote : '';
  return {
    illustrationUrl,
    ...(variantUrl === undefined ? {} : { variantUrl }),
    ...(backgroundUrl === undefined ? {} : { backgroundUrl }),
    opacity: clampUnit(spec.opacity, 1),
    glowIntensity: clampUnit(spec.glowIntensity, 0),
    reducedMotionNote,
  };
}
