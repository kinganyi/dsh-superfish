/**
 * 正式定稿美术资产白名单与 URL 映射（纯数据模块，零运行时依赖、零副作用）。
 *
 * owner 已逐字拍板「都定稿」，并确认所有定稿交付给程序资产均为本人自有作品
 * （sourceType 统一为 `'owner-created'`）。
 * - `sha256` 记录本目录发布文件（WebP / SVG）内容的哈希；
 * - `masterSha256` 记录素材库 `final/` 目录对应无损母版内容的哈希，构成完整溯源链。
 * 本文件同时被前端组件与后端 `sample-v3-dispatch` 白名单路由引用，保持单源不漂移。
 */

export type FinalAssetSourceType = 'owner-created' | 'ai-generated' | 'owner-provided' | 'oss-licensed';

export interface FinalPortraitAssetEntry {
  readonly file: string;
  readonly kind: 'portrait' | 'home-background' | 'onboarding-illustration' | 'logo';
  readonly pose: 'full' | 'chibi' | 'bust' | null;
  readonly mood: string | null;
  readonly sourceType: FinalAssetSourceType;
  readonly width: number;
  readonly height: number;
  /** 发布文件（WebP 或 SVG）自身的 sha256 哈希 */
  readonly sha256: string;
  /** 素材库 final/ 目录下的无损母版文件名 */
  readonly masterFile: string;
  /** final/ 无损母版文件的 sha256 哈希 */
  readonly masterSha256: string;
}

export const FINAL_PORTRAIT_ALLOWED_ASSETS: readonly FinalPortraitAssetEntry[] = [
  {
    // owner 亲绘并拍板定稿的正比日常 calm 主立绘（开心主帧，其余 mood 复用本张回退）
    file: 'm1-full-calm.webp',
    kind: 'portrait',
    pose: 'full',
    mood: 'calm',
    sourceType: 'owner-created',
    width: 1080,
    height: 1920,
    sha256: '7fc5b963d6a39209d8b0565d4294b1a202cc7dc8186f1f7e153fdb2d98438875',
    masterFile: 'm1-full-calm.png',
    masterSha256: 'b845a2baa0777bcc12a6916b0e84b95e3b1f81fed41132db492adc21417f72ac',
  },
  {
    // owner 亲绘并拍板定稿的 Q 版 calm 立绘
    file: 'm1-chibi-calm.webp',
    kind: 'portrait',
    pose: 'chibi',
    mood: 'calm',
    sourceType: 'owner-created',
    width: 512,
    height: 512,
    sha256: '9acb3b4cacd036569e014b0d9692f3cb4f78c746032fcf1ede7e0aa022b9b3ce',
    masterFile: 'm1-chibi-calm.png',
    masterSha256: 'ec7e55aba554016a242c6a9edecd2b15a2b8b6a962c23db08061583beb6f7447',
  },
  {
    // M3 主页纯背景底图（无人物、无贴纸鲸鱼），owner 确认自有作品并已拍板定稿
    file: 'm3-home-bg.webp',
    kind: 'home-background',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1600,
    height: 900,
    sha256: 'b1e4abc4187068c0ad3d15ccbbe09399717f95bb07387af45f0c84563fc9a236',
    masterFile: 'm3-home-bg.png',
    masterSha256: 'a70e09e32eed09d853574962bbe6f0ebc4e30b9241f9ab714ffbdc52f660e5f4',
  },
  {
    // M4 新用户冷启动插图（透明抠底定稿版），owner 确认自有作品并已拍板定稿
    file: 'm4-onboarding.webp',
    kind: 'onboarding-illustration',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 800,
    height: 800,
    sha256: 'bd72debcb99ffeec147c1ac64186f939dd1dd4d0f1dbe89a2a1cb8c74d5f68b2',
    masterFile: 'm4-onboarding.png',
    masterSha256: 'b870cb5f26f9657ee626453f98a1e6605097764750ed7e07ca0805e7f84df133',
  },
  {
    // 金色小鲸鱼 Logo 纯矢量版（仅作品牌标识，不混入立绘 assetMap），owner 拍板定稿
    file: 'logo-golden-whale.svg',
    kind: 'logo',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1280,
    height: 1048,
    sha256: 'fa57ce4c46d34adb4cfed4d2377c60cdc1e4676a4ac501739b6cc67680efeda5',
    masterFile: 'logo-golden-whale.svg',
    masterSha256: 'fa57ce4c46d34adb4cfed4d2377c60cdc1e4676a4ac501739b6cc67680efeda5',
  },
];

/** 立绘组件 assetMap：只放 `kind === 'portrait'` 的键，Logo 与背景/插图绝不混入。 */
export const FINAL_PORTRAIT_ASSET_MAP: Record<string, string> = {
  'full:calm': '/superfish/api/v3/final-assets/m1-full-calm.webp',
  'chibi:calm': '/superfish/api/v3/final-assets/m1-chibi-calm.webp',
};

export const FINAL_HOME_BG_URL = '/superfish/api/v3/final-assets/m3-home-bg.webp';
export const FINAL_ONBOARDING_ILLUSTRATION_URL = '/superfish/api/v3/final-assets/m4-onboarding.webp';
export const FINAL_LOGO_URL = '/superfish/api/v3/final-assets/logo-golden-whale.svg';

/**
 * 白名单精确查询：只接受与清单 `file` 完全相等的纯文件名，拒绝空串、`..` 与任何路径分隔符。
 * 前后端共用，后端静态路由据此判定是否允许返回文件。
 */
export function findAllowedFinalAsset(fileName: string): FinalPortraitAssetEntry | undefined {
  if (typeof fileName !== 'string' || fileName.length === 0) return undefined;
  if (fileName.includes('..') || fileName.includes('/') || fileName.includes('\\') || fileName.includes('\0')) {
    return undefined;
  }
  return FINAL_PORTRAIT_ALLOWED_ASSETS.find((entry) => entry.file === fileName);
}
