// @vitest-environment jsdom
/**
 * m6x 知识正文配图真实 DOM 回归（p2-knowledge-figure-dom-r7）。
 *
 * 挂载真实 useKnowledgeVault + KnowledgeLens；fetch 只模拟真实面板路由的 JSON：
 *   GET /superfish/api/vault/docs
 *   GET /superfish/api/n1/knowledge/items/doc%3A<docId>
 * 因此每个断言都经过真实的 mapVaultSummary → applyReaderItemToDoc 水合 → KnowledgeLens DOM。
 *
 * 覆盖：
 *  - 标题+单段、仅一段、空正文（合法 figureAsset）均展示配图；多段仍只渲染一次并保留在第二段之后；
 *  - 只有非空图注才渲染 figcaption（空串 / 纯空白 / 缺省都不产生空元素）；
 *  - 缺 figureAsset、非法 figureAsset（外链/artworkV3/data URI）一律不出图，不写入外链；
 *  - reloadCurrentDocFromServer 完整 reader 删除 figureAsset/figureCaption 后清旧图旧图注；切换 V2 无图注不沿用旧注；
 *  - ArtFrame fit="contain" 与 styles.ts 的 .mem-doc-figure-frame 16:9 适配保持不变；
 *  - 直接挂载 KnowledgeLens（绕过映射层）时，运行时非法 figureAsset 与纯空白图注也不出图/不渲染空 figcaption。
 *
 * 旧实现（HEAD 15ae4e55d766 的 KnowledgeLens.tsx：`idx === 1 && blocks.length > 1` + 无条件 figcaption）上，
 * 单段/空正文丢图、空图注渲染空 figcaption、单段重载前无图、直接挂载非法值仍出图等用例会失败；
 * 实测失败清单与证据见 .tmp/p2-knowledge-figure-dom-r7/report.md。
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KnowledgeLens } from "../src/client/components/memory/KnowledgeLens.tsx";
import {
  useKnowledgeVault,
  type KnowledgeVault,
} from "../src/client/components/memory/useKnowledgeVault.ts";
import type { ReaderItemDto } from "../src/client/components/memory/liveMemoryApi.ts";
import type { KnowledgeDoc } from "../src/client/components/memory/types.ts";
import { UI_RESHAPE_ART_URLS } from "../src/client/agent/home/portrait/assets/manifest.ts";

const DOC_ID = "doc-r7";
const TITLE = "海雾配图手记";
const UPDATED_AT = "2026-12-31T12:00:00.000Z";
const SHA = "a".repeat(64);
const DEFAULT_ALT = "海雾主题水彩配图";

const noop = (): void => {};
const stableOnSidePanelChange = (): void => {};
const stableOnStatus = (): void => {};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function jsonResponse(data: unknown, status = 200): Response {
  const ok = status >= 200 && status < 300;
  const payload = {
    ok,
    data: ok ? data : null,
    error: ok ? null : data,
    meta: { ts: UPDATED_AT, durationMs: 1 },
  };
  const text = JSON.stringify(payload);
  return {
    status,
    ok,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

interface ApiStub {
  /** 可随时改写；下一次 GET reader item 会返回最新 JSON（模拟外部删除/切换配图后重载）。 */
  state: { reader: ReaderItemDto };
  calls: string[];
}

function installApiStub(reader: ReaderItemDto): ApiStub {
  const state = { reader };
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, "http://localhost");
    const path = decodeURIComponent(url.pathname);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push(`${method} ${path}`);
    if (method === "GET" && path === "/superfish/api/vault/docs") {
      return jsonResponse([
        {
          docId: DOC_ID,
          relPath: "海雾/配图手记.md",
          title: state.reader.title ?? TITLE,
          currentVersion: state.reader.version ?? 1,
          presence: "present",
          aiVisible: true,
          brokenLinkCount: 0,
          updatedAt: state.reader.updatedAt ?? UPDATED_AT,
        },
      ]);
    }
    if (method === "GET" && path === `/superfish/api/n1/knowledge/items/doc:${DOC_ID}`) {
      return jsonResponse(state.reader);
    }
    return jsonResponse({ code: "NOT_FOUND", message: `unexpected route ${method} ${path}` }, 404);
  });
  return { state, calls };
}

/**
 * 组装完整 reader DTO。显式传 `figureAsset: undefined` / `figureCaption: undefined` 时 JSON 序列化会丢弃该键，
 * 与后端完整 reader 在删除 frontmatter 配图后的真实下发给出一致。
 */
function readerItem(bodyMarkdown: string, overrides: Partial<ReaderItemDto> = {}): ReaderItemDto {
  return {
    id: `doc:${DOC_ID}`,
    side: "knowledge",
    title: TITLE,
    bodyMarkdown,
    editBodyMarkdown: bodyMarkdown,
    canEdit: true,
    version: 1,
    sha256: SHA,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

interface HarnessHandle {
  vault: KnowledgeVault | null;
}

function Harness({ handle }: { readonly handle: HarnessHandle }) {
  const vault = useKnowledgeVault({ onNotify: noop, onExecuteExternal: noop });
  handle.vault = vault;
  return (
    <KnowledgeLens
      vault={vault}
      themeMode="light"
      hideSidePanels={false}
      onSidePanelChange={stableOnSidePanelChange}
      onStatus={stableOnStatus}
    />
  );
}

function figures(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-testid="kb-doc-figure"]'));
}

function queryFigure(root: ParentNode): HTMLElement | null {
  return root.querySelector<HTMLElement>('[data-testid="kb-doc-figure"]');
}

function readerBodyOf(root: ParentNode): HTMLElement {
  const el = root.querySelector<HTMLElement>('[data-testid="kb-reader-body"]');
  if (!el) throw new Error("kb-reader-body not found");
  return el;
}

async function mountLens(reader: ReaderItemDto): Promise<{
  view: ReturnType<typeof render>;
  container: HTMLElement;
  api: ApiStub;
  handle: HarnessHandle;
  readerBody: HTMLElement;
}> {
  const api = installApiStub(reader);
  const handle: HarnessHandle = { vault: null };
  const view = render(<Harness handle={handle} />);
  await waitFor(
    () => {
      const el = view.container.querySelector<HTMLElement>('[data-testid="kb-reader-body"]');
      if (!el || el.getAttribute("data-loaded") !== "true") throw new Error("reader not hydrated yet");
    },
    { timeout: 10_000 },
  );
  return { view, container: view.container, api, handle, readerBody: readerBodyOf(view.container) };
}

function renderLensWithVault(vault: KnowledgeVault) {
  return render(
    <KnowledgeLens
      vault={vault}
      themeMode="light"
      hideSidePanels={false}
      onSidePanelChange={stableOnSidePanelChange}
      onStatus={stableOnStatus}
    />,
  );
}

describe("KnowledgeLens 正文配图真实渲染/DOM（真实 useKnowledgeVault + 面板路由 JSON）", () => {
  it("标题+单段（两个段块）：配图仍跟在第二段之后，图注非空时渲染 figcaption", async () => {
    const { container, readerBody } = await mountLens(
      readerItem("## 海雾手记\n\n只有一段正文，标题与正文之间空一行。", {
        figureAsset: "artworkV1",
        figureCaption: "海雾主题水彩配图",
      }),
    );
    expect(readerBody.textContent).toContain("海雾手记");
    expect(readerBody.textContent).toContain("只有一段正文");
    const fig = queryFigure(readerBody);
    expect(fig).not.toBeNull();
    // 多段（含“标题+单段”）的既有位置保持：第二段块内、紧随正文节点之后。
    const block1 = readerBody.querySelector<HTMLElement>('[data-block-index="1"]');
    expect(block1?.querySelector('[data-testid="kb-doc-figure"]')).toBe(fig);
    expect(figures(container)).toHaveLength(1);
    const img = fig!.querySelector("img");
    expect(img?.getAttribute("src")).toBe(UI_RESHAPE_ART_URLS.artworkV1);
    expect(img?.getAttribute("alt")).toBe("海雾主题水彩配图");
    const caption = fig!.querySelector("figcaption");
    expect(caption?.textContent).toBe("海雾主题水彩配图");
    expect(caption?.className).toContain("mem-doc-caption");
  });

  it("仅一段正文：单段也按有效 figureAsset 展示配图（artworkV2 白名单 URL），缺图注不渲染空 figcaption", async () => {
    const { container, readerBody } = await mountLens(
      readerItem("只有一段正文，没有第二个空行。", { figureAsset: "artworkV2" }),
    );
    expect(readerBody.textContent).toContain("只有一段正文，没有第二个空行。");
    const fig = queryFigure(readerBody);
    expect(fig).not.toBeNull();
    // 旧实现要求 idx===1 && blocks.length>1，单段时这里永远为空。
    expect(readerBody.querySelector('[data-block-index="0"] [data-testid="kb-doc-figure"]')).toBe(fig);
    expect(fig!.getAttribute("data-figure-asset")).toBe("artworkV2");
    const img = fig!.querySelector("img");
    expect(img?.getAttribute("src")).toBe(UI_RESHAPE_ART_URLS.artworkV2);
    expect(img?.getAttribute("alt")).toBe(DEFAULT_ALT);
    expect(fig!.querySelector("figcaption")).toBeNull();
    expect(container.querySelector("figcaption")).toBeNull();
  });

  it("空正文（bodyMarkdown 为空串）但 figureAsset 有效：保留空态正文提示并展示配图与图注", async () => {
    const { container, readerBody } = await mountLens(
      readerItem("", { figureAsset: "artworkV1", figureCaption: "空正文也应有配图" }),
    );
    expect(readerBody.textContent).toContain("这篇文档还没有正文");
    const fig = queryFigure(readerBody);
    expect(fig).not.toBeNull();
    const img = fig!.querySelector("img");
    expect(img?.getAttribute("src")).toBe(UI_RESHAPE_ART_URLS.artworkV1);
    expect(fig!.querySelector("figcaption")?.textContent).toBe("空正文也应有配图");
    expect(figures(container)).toHaveLength(1);
  });

  it("多段正文：配图只渲染一次并保持在第二段之后，正文各段照常渲染", async () => {
    const body = "第一段正文：雾从海面升起。\n\n第二段正文：灯塔亮了起来。\n\n第三段正文：鲸鱼掠过水面。";
    const { container, readerBody } = await mountLens(
      readerItem(body, { figureAsset: "artworkV1", figureCaption: "多段图注" }),
    );
    expect(figures(container)).toHaveLength(1);
    const block1 = readerBody.querySelector<HTMLElement>('[data-block-index="1"]');
    expect(block1?.querySelector('[data-testid="kb-doc-figure"]')).not.toBeNull();
    expect(block1?.textContent).toContain("第二段正文");
    expect(readerBody.querySelector('[data-block-index="0"] [data-testid="kb-doc-figure"]')).toBeNull();
    expect(readerBody.querySelector('[data-block-index="2"] [data-testid="kb-doc-figure"]')).toBeNull();
    expect(readerBody.querySelectorAll("figcaption")).toHaveLength(1);
    expect(readerBody.textContent).toContain("第三段正文：鲸鱼掠过水面。");
  });

  const captionCases: ReadonlyArray<readonly [string, string | undefined]> = [
    ["空字符串", ""],
    ["纯空白", "   \n\t  "],
    ["缺省（不下发 figureCaption）", undefined],
  ];
  for (const [label, caption] of captionCases) {
    it(`图注${label}：配图照常显示但绝不渲染 figcaption（不产生空元素）`, async () => {
      const reader = readerItem("第一段正文：雾从海面升起。\n\n第二段正文：灯塔亮了起来。", {
        figureAsset: "artworkV1",
        ...(caption === undefined ? {} : { figureCaption: caption }),
      });
      const { container } = await mountLens(reader);
      const fig = queryFigure(container);
      expect(fig).not.toBeNull();
      expect(fig!.querySelector("figcaption")).toBeNull();
      expect(container.querySelectorAll("figcaption")).toHaveLength(0);
      const img = fig!.querySelector("img");
      expect(img?.getAttribute("alt")).toBe(DEFAULT_ALT);
      expect(img?.getAttribute("src")).toBe(UI_RESHAPE_ART_URLS.artworkV1);
    });
  }

  it("缺 figureAsset（即使带 figureCaption）：不出图、不渲染图注，正文正常显示", async () => {
    const { container, readerBody } = await mountLens(
      readerItem("第一段正文：雾从海面升起。\n\n第二段正文：灯塔亮了起来。", {
        figureCaption: "这份图注没有配图",
      }),
    );
    expect(queryFigure(container)).toBeNull();
    expect(container.querySelectorAll("figcaption")).toHaveLength(0);
    expect(readerBody.querySelectorAll("img")).toHaveLength(0);
    expect(readerBody.textContent).not.toContain("这份图注没有配图");
    expect(readerBody.textContent).toContain("第一段正文");
    expect(readerBody.textContent).toContain("第二段正文");
  });

  const badAssets: ReadonlyArray<readonly [string, string]> = [
    ["外部 URL", "https://evil.example.com/figure.png"],
    ["协议相对外链", "//cdn.example.com/figure.webp"],
    ["非法枚举", "artworkV3"],
    ["data URI/base64", "data:image/png;base64,AA"],
    ["站内任意资源路径", "/superfish/api/v3/final-assets/other.webp"],
  ];
  for (const [label, badAsset] of badAssets) {
    it(`完整 reader 携带非法 figureAsset（${label}）：不出图、DOM 无外链/非法值痕迹`, async () => {
      const polluted = {
        ...readerItem("第一段正文：雾从海面升起。\n\n第二段正文：灯塔亮了起来。", {
          figureCaption: "图注本身合法",
        }),
        figureAsset: badAsset,
      } as unknown as ReaderItemDto;
      const { container, readerBody } = await mountLens(polluted);
      expect(queryFigure(container)).toBeNull();
      expect(container.querySelectorAll("img")).toHaveLength(0);
      expect(container.querySelectorAll("figcaption")).toHaveLength(0);
      expect(readerBody.textContent).not.toContain("图注本身合法");
      expect(container.innerHTML).not.toContain("evil.example.com");
      expect(container.innerHTML).not.toContain("cdn.example.com");
      expect(container.innerHTML).not.toContain("data:image");
      expect(container.innerHTML).not.toContain("other.webp");
      expect(readerBody.textContent).toContain("第一段正文");
      expect(readerBody.textContent).toContain("第二段正文");
    });
  }

  const reloadBodies: ReadonlyArray<readonly [string, string]> = [
    ["单段", "只有一段正文，重载后将没有配图。"],
    ["多段", "第一段正文：雾从海面升起。\n\n第二段正文：灯塔亮了起来。"],
  ];
  for (const [label, body] of reloadBodies) {
    it(`${label}正文重载：完整 reader 删除 figureAsset/figureCaption 后清旧图旧图注，正文更新`, async () => {
      const { container, handle, api } = await mountLens(
        readerItem(body, { figureAsset: "artworkV1", figureCaption: "重载前的旧图注" }),
      );
      const before = queryFigure(container);
      expect(before).not.toBeNull();
      expect(before!.querySelector("figcaption")?.textContent).toBe("重载前的旧图注");

      const nextBody = `${body} 重载后正文已更新。`;
      api.state.reader = readerItem(nextBody);
      let ok = false;
      await act(async () => {
        ok = await handle.vault!.reloadCurrentDocFromServer();
      });
      expect(ok).toBe(true);
      // 真实重载路径：GET /n1/knowledge/items 再次请求（首次水合 1 次 + 重载 1 次）。
      expect(api.calls.filter((c) => c === `GET /superfish/api/n1/knowledge/items/doc:${DOC_ID}`)).toHaveLength(2);

      const after = readerBodyOf(container);
      expect(queryFigure(container)).toBeNull();
      expect(container.querySelectorAll("figcaption")).toHaveLength(0);
      expect(after.querySelectorAll("img")).toHaveLength(0);
      expect(after.textContent).not.toContain("重载前的旧图注");
      expect(after.textContent).toContain("重载后正文已更新");
    });
  }

  it("重载从 V1+图注 切换为 V2 无图注：换图不沿用旧图注，也不产生空 figcaption", async () => {
    const body = "第一段正文：雾从海面升起。\n\n第二段正文：灯塔亮了起来。";
    const { container, handle, api } = await mountLens(
      readerItem(body, { figureAsset: "artworkV1", figureCaption: "V1旧图注" }),
    );
    expect(queryFigure(container)?.querySelector("figcaption")?.textContent).toBe("V1旧图注");

    api.state.reader = readerItem(body, { figureAsset: "artworkV2" });
    let ok = false;
    await act(async () => {
      ok = await handle.vault!.reloadCurrentDocFromServer();
    });
    expect(ok).toBe(true);
    const fig = queryFigure(container);
    expect(fig).not.toBeNull();
    expect(fig!.getAttribute("data-figure-asset")).toBe("artworkV2");
    expect(fig!.querySelector("img")?.getAttribute("src")).toBe(UI_RESHAPE_ART_URLS.artworkV2);
    expect(fig!.querySelector("figcaption")).toBeNull();
    expect(container.innerHTML).not.toContain("V1旧图注");
  });

  it("直接挂载 KnowledgeLens（绕过映射层）：运行时非法 figureAsset 不出图，纯空白图注不渲染 figcaption", async () => {
    const { view, handle } = await mountLens(
      readerItem("第一段正文：雾从海面升起。\n\n第二段正文：灯塔亮了起来。", {
        figureAsset: "artworkV1",
        figureCaption: "原图注",
      }),
    );
    const baseVault = handle.vault!;
    const doc = baseVault.currentDoc!;
    expect(doc.figureAsset).toBe("artworkV1");
    view.unmount();

    // 1) 运行时混入非白名单 figureAsset（组件层也必须防御，不得退化成 artworkV1 或写入外链）。
    const polluted: KnowledgeVault = {
      ...baseVault,
      currentDoc: {
        ...doc,
        figureAsset: "https://evil.example.com/figure.png" as unknown as KnowledgeDoc["figureAsset"],
        figureCaption: "原图注",
      },
    };
    const directPolluted = renderLensWithVault(polluted);
    expect(queryFigure(directPolluted.container)).toBeNull();
    expect(directPolluted.container.querySelectorAll("img")).toHaveLength(0);
    expect(directPolluted.container.querySelectorAll("figcaption")).toHaveLength(0);
    expect(directPolluted.container.innerHTML).not.toContain("evil.example.com");
    expect(directPolluted.container.textContent).not.toContain("原图注");
    directPolluted.unmount();

    // 2) 纯空白图注即使绕过了映射层，组件也不得渲染空 figcaption（有配图仍照常显示）。
    const blankCaption: KnowledgeVault = {
      ...baseVault,
      currentDoc: { ...doc, figureAsset: "artworkV1", figureCaption: "   \n\t  " },
    };
    const directBlank = renderLensWithVault(blankCaption);
    const fig = queryFigure(directBlank.container);
    expect(fig).not.toBeNull();
    expect(fig!.querySelector("img")?.getAttribute("src")).toBe(UI_RESHAPE_ART_URLS.artworkV1);
    expect(fig!.querySelector("img")?.getAttribute("alt")).toBe(DEFAULT_ALT);
    expect(fig!.querySelector("figcaption")).toBeNull();
    expect(directBlank.container.querySelectorAll("figcaption")).toHaveLength(0);
  });

  it("配图保持 contain 与 16:9 视觉适配：ArtFrame fit=contain，样式表 .mem-doc-figure-frame 规则仍在", async () => {
    const { container } = await mountLens(
      readerItem("只有一段正文，用来核对配图比例样式。", {
        figureAsset: "artworkV1",
        figureCaption: "比例图注",
      }),
    );
    const fig = queryFigure(container);
    expect(fig).not.toBeNull();
    const frame = fig!.querySelector<HTMLElement>(".mem-doc-figure-frame");
    expect(frame).not.toBeNull();
    expect(frame!.getAttribute("data-framed-art")).toBe("true");
    expect(frame!.className).toContain("mem-art-frame");
    const img = fig!.querySelector("img");
    expect(img?.style.objectFit).toBe("contain");
    expect(img?.style.objectPosition).toContain("56%");

    const styles = readFileSync(
      join(process.cwd(), "src", "client", "components", "memory", "styles.ts"),
      "utf8",
    );
    expect(/\.mem-doc-figure\s*\{/.test(styles)).toBe(true);
    const frameRule = /\.mem-doc-figure-frame\s*\{([^}]*)\}/.exec(styles)?.[1] ?? "";
    expect(frameRule).toContain("width: 100%");
    expect(frameRule).toContain("max-width: 560px");
    expect(frameRule).toContain("height: auto");
    expect(frameRule).toContain("aspect-ratio: 16/9");
  });
});
