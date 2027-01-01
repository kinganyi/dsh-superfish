/**
 * Scene presets for `SfLoading` (`src/client/components/loading-scenes.ts`).
 *
 * Pure data + pure helpers only (no React, no side effects, no network):
 * - Scene illustration mapping only uses non-character watercolor art from the
 *   whitelisted static HTTP route `/superfish/api/v3/final-assets/<file>.webp`
 *   (never character portraits, never inline base64 images).
 * - Scene-specific tip pools carry real product facts; non-general scenes merge
 *   their pool with the user's configured loading tips (deduplicated).
 * - `general` and `boot` keep using the user's tip pool unchanged.
 */
import { UI_RESHAPE_ART_URLS } from "../agent/home/portrait/assets/manifest.ts";

export type SfLoadingScene =
  | "general"
  | "works"
  | "memory"
  | "partners"
  | "ai"
  | "ingest"
  | "media"
  | "boot";

export const SF_LOADING_SCENES: readonly SfLoadingScene[] = [
  "general",
  "works",
  "memory",
  "partners",
  "ai",
  "ingest",
  "media",
  "boot",
];

export const SCENE_DEFAULT_LABELS: Readonly<Record<SfLoadingScene, string>> = {
  general: "正在加载…",
  works: "正在取回作品…",
  memory: "正在翻开书房…",
  partners: "正在清点伙伴…",
  ai: "她正在认真思考…",
  ingest: "正在整理这批资料…",
  media: "画面准备中…",
  boot: "正在唤醒超级肥鱼…",
};

/** Illustration URL per scene; `general` and `boot` intentionally use the gold-whale stage. */
export const SCENE_ILLUSTRATIONS: Readonly<Partial<Record<SfLoadingScene, string>>> = {
  works: UI_RESHAPE_ART_URLS.artworkV1,
  memory: UI_RESHAPE_ART_URLS.stillLife,
  partners: UI_RESHAPE_ART_URLS.artworkV2,
  ai: UI_RESHAPE_ART_URLS.studioBg,
  ingest: UI_RESHAPE_ART_URLS.stillLife,
  media: UI_RESHAPE_ART_URLS.artworkV2,
};

/**
 * Intrinsic pixel size of each scene illustration asset (measured on the shipped
 * `.webp` files): artworkV1/artworkV2/studioBg are 1920×1080 (16:9), stillLife is 960×960 (1:1).
 */
export const SCENE_ILLUSTRATION_SIZES: Readonly<
  Partial<Record<SfLoadingScene, { readonly width: number; readonly height: number }>>
> = {
  works: { width: 1920, height: 1080 },
  memory: { width: 960, height: 960 },
  partners: { width: 1920, height: 1080 },
  ai: { width: 1920, height: 1080 },
  ingest: { width: 960, height: 960 },
  media: { width: 1920, height: 1080 },
};

const DEFAULT_ILLUSTRATION_SIZE = { width: 1920, height: 1080 } as const;

/** Intrinsic `{ width, height }` for a scene's illustration `<img>` attributes. */
export function sceneIllustrationSize(
  scene: SfLoadingScene,
): { readonly width: number; readonly height: number } {
  return SCENE_ILLUSTRATION_SIZES[scene] ?? DEFAULT_ILLUSTRATION_SIZE;
}

export type SfLoadingTipScene = Exclude<SfLoadingScene, "general" | "boot">;

export const SCENE_LOADING_TIPS: Readonly<Record<SfLoadingTipScene, readonly string[]>> = {
  works: [
    "图片、视频、文本和链接各有默认看法。",
    "图片能框选，视频能按时刻批注。",
    "批注会直接写进真实成果版本。",
    "网址默认用安全信息卡打开。",
    "未生成快照会如实说明原因。",
    "下拉框可切换查看历史版本。",
  ],
  memory: [
    "记忆和它的原话出处放在一起。",
    "对 AI 隐藏的记忆不会注入上下文。",
    "离开未保存文档前会先提醒你。",
    "提案可采纳、改后采纳或搁置。",
    "语料片段能两跳找回原记忆。",
    "误改正文可从版本面板找回。",
  ],
  partners: [
    "点头像就能换伙伴的形象。",
    "挂载的职能决定伙伴的本领。",
    "职能草稿确认发布后才生效。",
    "三种岗位在花名册各司其职。",
    "未发布已挂载职能暂不注入提示。",
    "水彩横幅对应伙伴擅长的手艺。",
  ],
  ai: [
    "她读上下文时也在回看之前的否决项。",
    "后台排队超时走确定性回退。",
    "点开出处就能核对当时的原话。",
    "聊天在真实会话里继续，不假装回复。",
    "职能发布与验收标准等你确认。",
    "做过的方案下个会话接着用。",
  ],
  ingest: [
    "导入前先勾选预检清单条目。",
    "同名文档会请你确认再覆盖。",
    "文档按目录放好方便翻找。",
    "断链可在面板里修改指向。",
    "来源和原话记录一起保留。",
    "确认预检清单后才写入知识库。",
  ],
  media: [
    "原片准备好后会柔和淡入。",
    "视频出帧前倍速批注已可用。",
    "按时刻提意见会先暂停视频。",
    "首帧好了提示会自动收起。",
    "图片失败可点重试重新拉取。",
    "首帧可播后准备提示自动收起。",
  ],
};

export function isSfLoadingScene(value: unknown): value is SfLoadingScene {
  return typeof value === "string" && (SF_LOADING_SCENES as readonly string[]).includes(value);
}

export function sceneDefaultLabel(scene: SfLoadingScene): string {
  return SCENE_DEFAULT_LABELS[scene] ?? "正在加载…";
}

export function sceneIllustrationUrl(scene: SfLoadingScene): string | null {
  return SCENE_ILLUSTRATIONS[scene] ?? null;
}

export function sceneTipPool(
  scene: SfLoadingScene,
  userTips: readonly string[],
): readonly string[] {
  if (scene === "general" || scene === "boot") return userTips;
  const sceneTips = SCENE_LOADING_TIPS[scene] ?? [];
  if (userTips.length === 0) return sceneTips;
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const item of [...sceneTips, ...userTips]) {
    if (typeof item !== "string" || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    merged.push(item);
  }
  return merged.length > 0 ? merged : sceneTips;
}

/** Pick a random tip from `pool`, avoiding `exclude` whenever another option exists. */
export function pickTipFromPool(
  pool: readonly string[],
  exclude?: string,
  rand: () => number = Math.random,
): string {
  const fallback = pool.length > 0 ? pool : ["正在加载…"];
  const fresh = typeof exclude === "string" && exclude.length > 0
    ? fallback.filter((tip) => tip !== exclude)
    : fallback;
  const candidates = fresh.length > 0 ? fresh : fallback;
  let roll = 0;
  try {
    roll = typeof rand === "function" ? Number(rand()) : 0;
  } catch {
    roll = 0;
  }
  if (!Number.isFinite(roll) || roll < 0) roll = 0;
  if (roll >= 1) roll = 0.999999999;
  const index = Math.floor(roll * candidates.length);
  return candidates[index] ?? candidates[0]!;
}

export function pickSceneLoadingTip(
  scene: SfLoadingScene,
  userTips: readonly string[],
  exclude?: string,
  rand?: () => number,
): string {
  return pickTipFromPool(sceneTipPool(scene, userTips), exclude, rand);
}
