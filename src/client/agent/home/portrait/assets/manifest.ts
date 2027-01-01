/**
 * 正式定稿美术资产白名单与 URL 映射（纯数据模块，零运行时依赖、零副作用）。
 *
 * owner 已逐字拍板「都定稿」，并确认所有定稿交付给程序资产均为本人自有作品
 * （sourceType 统一为 `'owner-created'`）。
 * - `sha256` 记录本目录发布文件（WebP / SVG）内容的哈希；
 * - `masterSha256` 记录素材库 `final/` 目录对应无损母版内容的哈希，构成完整溯源链。
 * 本文件同时被前端组件与后端 `sample-v3-dispatch` 白名单路由引用，保持单源不漂移。
 */

export type FinalAssetSourceType = 'owner-created';

export interface FinalPortraitAssetEntry {
  readonly file: string;
  readonly kind:
    | 'portrait'
    | 'home-background'
    | 'onboarding-illustration'
    | 'logo'
    | 'ui-portrait'
    | 'ui-illustration'
    | 'ui-scene'
    | 'presence-video';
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
    sha256: 'ea107f1e20fe40290473937a11a9a68d3740c2bba2d2a2438a791e4c2aaac8ab',
    masterFile: 'logo-golden-whale.svg',
    masterSha256: 'ea107f1e20fe40290473937a11a9a68d3740c2bba2d2a2438a791e4c2aaac8ab',
  },
  // 本轮统一重绘并验收的美术资产（owner 定稿授权 sourceType=owner-created）。
  // 以下 7 项发布文件与素材库 dist/ 归档文件逐字节一致，masterFile 记归档源文件名，
  // masterSha256 如实记该归档文件的字节哈希（与发布文件哈希相同）。
  {
    // 金瞳立绘母版（柔雾珠光底，素色状态）
    file: 'r2-she-golden-master.webp',
    kind: 'ui-portrait',
    pose: null,
    mood: 'golden-master',
    sourceType: 'owner-created',
    width: 1067,
    height: 1600,
    sha256: 'c99e07198a341c991883390a43258d5002403e01cccf90ce3e54e87efc423363',
    masterFile: 'she-golden-maid-master-v1.webp',
    masterSha256: 'c99e07198a341c991883390a43258d5002403e01cccf90ce3e54e87efc423363',
  },
  {
    // 金瞳微笑差分（与母版像素级对齐）
    file: 'r2-she-golden-smile.webp',
    kind: 'ui-portrait',
    pose: null,
    mood: 'golden-smile',
    sourceType: 'owner-created',
    width: 1067,
    height: 1600,
    sha256: '4ef2ee46172a139247e11b55f4b7eb69af67a23a7dddca22932b8b89f6cf9e59',
    masterFile: 'she-golden-smile-v1.webp',
    masterSha256: '4ef2ee46172a139247e11b55f4b7eb69af67a23a7dddca22932b8b89f6cf9e59',
  },
  {
    // 金瞳透明立绘（RGBA 透明底）
    file: 'r2-she-golden-cutout.webp',
    kind: 'ui-portrait',
    pose: null,
    mood: 'golden-cutout',
    sourceType: 'owner-created',
    width: 1105,
    height: 1600,
    sha256: 'bb15367dd2cd634d099e05b37457b670a9029202849c6b78d72f81e2d79b4641',
    masterFile: 'she-golden-maid-cutout-v1.webp',
    masterSha256: 'bb15367dd2cd634d099e05b37457b670a9029202849c6b78d72f81e2d79b4641',
  },
  {
    // 晨光海景工作室场景底图
    file: 'r2-studio-seaside-bg.webp',
    kind: 'ui-scene',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1920,
    height: 1080,
    sha256: 'ccced967b5d43e000391b8dfe5a54d084d5aa6dab63585dc6a144254550477da',
    masterFile: 'studio-seaside-bg.webp',
    masterSha256: 'ccced967b5d43e000391b8dfe5a54d084d5aa6dab63585dc6a144254550477da',
  },
  {
    // 作品样片 V1 晨光清晓
    file: 'r2-artwork-whale-v1.webp',
    kind: 'ui-illustration',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1920,
    height: 1080,
    sha256: 'a1fb9269e397303445e7fa1fd24b47733810e4969366f0eaabc322c768a54528',
    masterFile: 'artwork-whale-cottage-v1.webp',
    masterSha256: 'a1fb9269e397303445e7fa1fd24b47733810e4969366f0eaabc322c768a54528',
  },
  {
    // 作品样片 V2 暮色暖灯
    file: 'r2-artwork-whale-v2.webp',
    kind: 'ui-illustration',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1920,
    height: 1080,
    sha256: 'afc71cc4bbe258771ccd1ae53da30846f5c5a6e666a8d6d695865b3833af567c',
    masterFile: 'artwork-whale-cottage-v2.webp',
    masterSha256: 'afc71cc4bbe258771ccd1ae53da30846f5c5a6e666a8d6d695865b3833af567c',
  },
  {
    // 画册静物小插画
    file: 'r2-still-life-artbook.webp',
    kind: 'ui-illustration',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 960,
    height: 960,
    sha256: 'c31ecb693b44d70c510d5bce002e850d31848a9702e637a3b03dab29416cf05d',
    masterFile: 'still-life-artbook-v1.webp',
    masterSha256: 'c31ecb693b44d70c510d5bce002e850d31848a9702e637a3b03dab29416cf05d',
  },
  // 「超级肥鱼」互动主场视频资产：视频母版即发布源文件，masterFile 记同一文件名，
  // masterSha256 如实记同一文件字节哈希；来源标签统一为 owner-created。
  {
    // 待机循环（5.04s · 786×1178 · 24fps）
    file: 'she-loop-5s-seedance25-v1.mp4',
    kind: 'presence-video',
    pose: 'full',
    mood: 'idle-loop',
    sourceType: 'owner-created',
    width: 786,
    height: 1178,
    sha256: 'b686c706824a5c429b986dbca91d051c35a331daea7fb1f265a4f44ff429ed5c',
    masterFile: 'she-loop-5s-seedance25-v1.mp4',
    masterSha256: 'b686c706824a5c429b986dbca91d051c35a331daea7fb1f265a4f44ff429ed5c',
  },
  {
    // 开心回应（5.04s · 786×1178 · 24fps）
    file: 'she-react-smile-v1.mp4',
    kind: 'presence-video',
    pose: 'full',
    mood: 'smile',
    sourceType: 'owner-created',
    width: 786,
    height: 1178,
    sha256: '46b4b993cdd16574c433b31448395b6026a1a0f9d8143657e7afcdf3dd3c5262',
    masterFile: 'she-react-smile-v1.mp4',
    masterSha256: '46b4b993cdd16574c433b31448395b6026a1a0f9d8143657e7afcdf3dd3c5262',
  },
  {
    // 专注倾听回应（5.04s · 786×1178 · 24fps）
    file: 'she-react-listen-v1.mp4',
    kind: 'presence-video',
    pose: 'full',
    mood: 'listen',
    sourceType: 'owner-created',
    width: 786,
    height: 1178,
    sha256: '00eb7f59d7ab9ce448b00e2ad432d1acee4fd60dd64ed61103a94808ae8c7fe5',
    masterFile: 'she-react-listen-v1.mp4',
    masterSha256: '00eb7f59d7ab9ce448b00e2ad432d1acee4fd60dd64ed61103a94808ae8c7fe5',
  },
  {
    // 晨雾海港灯塔水彩横幅
    file: 'c4-watercolor-lighthouse.webp',
    kind: 'ui-illustration',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1600,
    height: 900,
    sha256: '7f0760272493ee5d834076aead6946b870965150202173b6cd91b1267bb700d6',
    masterFile: 'c4-watercolor-lighthouse.png',
    masterSha256: '54f4bf422496af43ebd15b01f3ec0067d46bf18432d0228b86f0780574810a25',
  },
  {
    // 明亮画室水彩横幅
    file: 'c4-watercolor-workshop.webp',
    kind: 'ui-illustration',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1600,
    height: 900,
    sha256: 'dfcc48becb3faad54b73f7e4d704426b9ef330cb3b21f647734e284d2bd85b17',
    masterFile: 'c4-watercolor-workshop.png',
    masterSha256: 'c06cc3451026c7d9be1b7aa48609eba53a49869d8bca3a3f8ee45a741a659c91',
  },
  {
    // 窗边茶歇水彩横幅
    file: 'c4-watercolor-window-tea.webp',
    kind: 'ui-illustration',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1600,
    height: 900,
    sha256: '64b691fe020b6ef46274e38865f856d3a6934c4314c62425035724d7108b7cfc',
    masterFile: 'c4-watercolor-window-tea.png',
    masterSha256: 'b188f1134f19df72b9ad8088eb71063415af65339b5956baf862d25d6432e726',
  },
  {
    // 海面帆船水彩横幅
    file: 'c4-watercolor-sailboat.webp',
    kind: 'ui-illustration',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1600,
    height: 900,
    sha256: '0666507de429b7365608587ce76e82cc4aaa036c871487499c7bbc52a05e75f1',
    masterFile: 'c4-watercolor-sailboat.png',
    masterSha256: 'ee824fce3884de159dbdab97ac8bc51a99a9b39d0ccc64de42e9befcfe840257',
  },
  {
    // 田野手记水彩横幅
    file: 'c4-watercolor-field-notes.webp',
    kind: 'ui-illustration',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1600,
    height: 900,
    sha256: '6fff21cfb47d372f695f49c4f07c04c4d0666c00bce57290d4f8860a58576266',
    masterFile: 'c4-watercolor-field-notes.png',
    masterSha256: '32103b0013cabee1ff10e171f66b190b65ca0b2a1d58829e072ae3fb300b238f',
  },
  {
    // 石拱桥水景水彩横幅
    file: 'c4-watercolor-arched-bridge.webp',
    kind: 'ui-illustration',
    pose: null,
    mood: null,
    sourceType: 'owner-created',
    width: 1600,
    height: 900,
    sha256: 'fb2b9afbd982fe3dc63709059ddf77b5f2ff25a837035083d9eab494c9023979',
    masterFile: 'c4-watercolor-arched-bridge.png',
    masterSha256: '003fa81ee90c7256f86365e53800a394a0d014a5a91b56af78c43569c3379684',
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
 * 本轮统一重绘并验收的美术资产静态 HTTP 路由（单源常量，场景组件只从这里引用，禁止硬编码散落；
 * 也不得以模块导入方式内联成 data URI）。每个路径的文件名均在上方白名单内。
 */
export const UI_RESHAPE_ART_URLS = {
  sheMaster: '/superfish/api/v3/final-assets/r2-she-golden-master.webp',
  sheSmile: '/superfish/api/v3/final-assets/r2-she-golden-smile.webp',
  sheCutout: '/superfish/api/v3/final-assets/r2-she-golden-cutout.webp',
  studioBg: '/superfish/api/v3/final-assets/r2-studio-seaside-bg.webp',
  artworkV1: '/superfish/api/v3/final-assets/r2-artwork-whale-v1.webp',
  artworkV2: '/superfish/api/v3/final-assets/r2-artwork-whale-v2.webp',
  stillLife: '/superfish/api/v3/final-assets/r2-still-life-artbook.webp',
} as const;

/**
 * 「超级肥鱼」互动主场三段视频的单源静态路由（文件名均在白名单 `FINAL_PORTRAIT_ALLOWED_ASSETS` 内）。
 * 产品代码只从本常量引用，禁止内联成 data URI 或硬编码散落。
 */
export const SHE_HOME_VIDEO_URLS = {
  idleLoop: '/superfish/api/v3/final-assets/she-loop-5s-seedance25-v1.mp4',
  greetSmile: '/superfish/api/v3/final-assets/she-react-smile-v1.mp4',
  listen: '/superfish/api/v3/final-assets/she-react-listen-v1.mp4',
} as const;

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
