/**
 * R-36（IN-2026-12-28-055）：官方插件页 SuperFish logo 去深色底并放大鲸鱼。
 *
 * 背景：`package.json` 的 `"icon": "icon.svg"` 指向仓库根目录的图标文件，宿主在官方
 * 插件页三处（左侧已安装列表、详情顶部、包含的组件行）都加载这张 SVG。旧版 SVG 自己
 * 画了一块深墨绿渐变圆角矩形当背景，且鲸鱼在 512 画布里四周留白偏多，导致官方同样大小
 * 的显示框里既带深色底、鲸鱼又显小。
 *
 * 锁定的验收点：
 *  - `package.json` 的 `icon`/`files` 仍指向 `icon.svg`；
 *  - `icon.svg` 不含 `<rect>` / `<defs>` / `linearGradient` / `url(#sea)`，完全透明底；
 *  - 6 条鲸鱼 path 原样保留：4 条金黄 `#FFC905`、2 条奶白 `#FEF5E6`；
 *  - `viewBox` 是 4 个数值的正方形且边长明显小于原 512（已裁剪放大）；
 *  - `viewBox` 中心与鲸鱼真实 bbox 中心重合（居中），单边距约 5.5%；
 *  - 鲸鱼宽度占 viewBox 的比例由修复前的 77.47% 提升到 ≥88%。
 *
 * 鲸鱼真实 bbox 来自无头 Edge 实测（`getBBox()` 经 `getCTM()` 变换与 6 条 path
 * `getBoundingClientRect()` 并集两种方式一致）：在 512 画布上为
 * x=52.399914, y=94.399947, w=396.63855, h=304.935745。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const readRepoText = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");

/** 鲸鱼本体在原始 512×512 画布上的真实包围盒（无头 Edge 实测，两种测量方式一致）。 */
const WHALE_BBOX = {
  x: 52.399914,
  y: 94.399947,
  w: 396.63855,
  h: 304.935745,
} as const;

const ORIGINAL_CANVAS_SIDE = 512;

const svg = readRepoText("../icon.svg");
const pkg = JSON.parse(readRepoText("../package.json")) as {
  icon: string;
  files: string[];
};

describe("R-36 · 官方插件页 SuperFish logo 透明底 + 裁剪放大", () => {
  it("package.json 仍把 icon.svg 声明为插件图标并随包发布", () => {
    expect(pkg.icon).toBe("icon.svg");
    expect(pkg.files).toContain("icon.svg");
  });

  it("icon.svg 不含深色背景底：无 <rect>、无 <defs>、无 linearGradient、无 url(#sea)", () => {
    expect(svg).not.toMatch(/<rect\b/i);
    expect(svg).not.toMatch(/<defs\b/i);
    expect(svg).not.toMatch(/linearGradient/i);
    expect(svg).not.toContain('url(#sea)');
    expect(svg).not.toContain('fill="url(#sea)"');
    // 原深色渐变的两枚色标不得残留
    expect(svg).not.toContain("#1D606C");
    expect(svg).not.toContain("#0E3642");
    // 不靠白色底板冒充透明：只允许 6 条鲸鱼 path，不允许任何额外图形/位图
    expect(svg).not.toMatch(/<image\b/i);
    expect(svg).not.toMatch(/<circle\b/i);
    expect(svg).not.toMatch(/<ellipse\b/i);
  });

  it("6 条鲸鱼 path 原样保留：4 条金黄 #FFC905、2 条奶白 #FEF5E6，外层 transform 不变", () => {
    const paths = svg.match(/<path\b[^>]*\/>/g) ?? [];
    expect(paths).toHaveLength(6);
    expect(svg.match(/<path d="M /g) ?? []).toHaveLength(6);
    expect(svg.match(/#FFC905/g) ?? []).toHaveLength(4);
    expect(svg.match(/#FEF5E6/g) ?? []).toHaveLength(2);
    expect(svg.match(/fill="#FFC905"/g) ?? []).toHaveLength(4);
    expect(svg.match(/fill="#FEF5E6"/g) ?? []).toHaveLength(2);
    expect(svg).toContain('<g transform="translate(24, 66) scale(1.42)">');
  });

  it("根节点保留 SVG 命名空间与 512×512 固有尺寸", () => {
    expect(svg).toMatch(/<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(svg).toMatch(/<svg\b[^>]*width="512"/);
    expect(svg).toMatch(/<svg\b[^>]*height="512"/);
  });

  it("viewBox 为 4 个数值的正方形，边长明显小于原 512（已裁剪放大）", () => {
    const match = svg.match(/<svg\b[^>]*\bviewBox="([^"]+)"/);
    expect(match, "icon.svg 必须声明 viewBox").not.toBeNull();
    const raw = (match?.[1] ?? "").trim();
    const parts = raw.split(/\s+/);
    expect(parts).toHaveLength(4);
    const viewBox = parts.map(Number);
    expect(viewBox.every((n) => Number.isFinite(n))).toBe(true);
    // 正方形 viewBox：第 3、4 个数相等
    expect(viewBox[2]).toBe(viewBox[3]);
    // 明显小于原来的 512
    expect(viewBox[2]).toBeLessThan(460);
    expect(viewBox[2]).toBeLessThan(ORIGINAL_CANVAS_SIDE);
  });

  it("新 viewBox 严格以鲸鱼 bbox 为中心，并留出约 5.5% 的均匀单边距", () => {
    const match = svg.match(/<svg\b[^>]*\bviewBox="([^"]+)"/);
    const viewBox = (match?.[1] ?? "").trim().split(/\s+/).map(Number);
    expect(viewBox).toHaveLength(4);

    const [vx, vy, vw, vh] = viewBox as [number, number, number, number];
    const viewCenterX = vx + vw / 2;
    const viewCenterY = vy + vh / 2;
    const whaleCenterX = WHALE_BBOX.x + WHALE_BBOX.w / 2;
    const whaleCenterY = WHALE_BBOX.y + WHALE_BBOX.h / 2;
    // 水平/垂直中心与鲸鱼真实 bbox 中心重合（容差 0.001 用户单位）
    expect(Math.abs(viewCenterX - whaleCenterX)).toBeLessThan(0.001);
    expect(Math.abs(viewCenterY - whaleCenterY)).toBeLessThan(0.001);

    // 正方形 viewBox 内：左右留白相等、上下留白相等，鲸鱼不贴边
    const padX = (vw - WHALE_BBOX.w) / 2;
    const padY = (vh - WHALE_BBOX.h) / 2;
    expect(padX).toBeGreaterThan(0);
    expect(padY).toBeGreaterThan(padX); // 鲸鱼宽大于高 → 正方形框内上下留白多于左右
    // 以长边（宽）为基准留约 5.5% 单边距
    expect(padX).toBeCloseTo(Math.max(WHALE_BBOX.w, WHALE_BBOX.h) * 0.055, 1);
  });

  it("鲸鱼宽度占比：修复前 77.47% → 修复后 ≥ 88%（放大约 16%）", () => {
    const match = svg.match(/<svg\b[^>]*\bviewBox="([^"]+)"/);
    const viewBox = (match?.[1] ?? "").trim().split(/\s+/).map(Number);
    expect(viewBox).toHaveLength(4);

    const beforeRatio = WHALE_BBOX.w / ORIGINAL_CANVAS_SIDE;
    const afterRatio = WHALE_BBOX.w / (viewBox[2] as number);
    expect(beforeRatio).toBeCloseTo(0.7747, 3);
    expect(afterRatio).toBeGreaterThanOrEqual(0.88);
    expect(afterRatio - beforeRatio).toBeGreaterThan(0.1);
  });
});
