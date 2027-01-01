// @vitest-environment node
/**
 * m6x 知识正文配图链路回归（p2-knowledge-figure / p2-knowledge-figure-reload）：
 * 真实磁盘 Markdown YAML frontmatter → Vault detail.frontmatter → N1KnowledgeService.docItem
 * → HTTP 路由 JSON DTO（ReaderItemDto）→ applyReaderItemToDoc → KnowledgeDoc。
 * 只接受内置枚举 artworkV1 / artworkV2；非法值与任意 URL 一律忽略，绝不写入 KnowledgeDoc。
 * 完整 reader（item.bodyMarkdown 为 string，含空串）：figureAsset 非 artworkV1/V2 即为 undefined，
 * figureCaption 非非空字符串（含空串/纯空白）即为 undefined，绝不回退 doc 旧图或旧图注；
 * 部分 DTO（item.bodyMarkdown 非 string）：保留 doc 原 figureAsset 与 figureCaption。
 * 正文（bodyMarkdown/content）与编辑底稿（editBodyMarkdown/editContent/canEdit）语义不变。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import {
  N1KnowledgeService,
  N1_FIGURE_CAPTION_MAX,
} from "../src/app/knowledge/n1-knowledge-service.ts";
import { handleN1KnowledgeBotRoutes } from "../src/host/routes/n1-knowledge-bot-routes.ts";
import { extractVaultBodyText, toLfText } from "../src/domain/vault-edit.ts";
import type { N1ReaderItem } from "../src/shared/stage-n1-contracts.ts";
import type { ReaderItemDto } from "../src/client/components/memory/liveMemoryApi.ts";
import {
  applyReaderItemToDoc,
  mapVaultSummary,
} from "../src/client/components/memory/memoryLiveMappers.ts";
import type { KnowledgeDoc } from "../src/client/components/memory/types.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function makeWorld() {
  const root = mkdtempSync(join(tmpdir(), "m6x-knowledge-figure-"));
  const storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  const service = new N1KnowledgeService(engine, storage.controlDb);
  cleanups.push(() => {
    try {
      storage.close();
    } catch {
      /* already closed */
    }
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* best effort */
    }
  });
  return { root, storage, engine, service };
}

type World = ReturnType<typeof makeWorld>;

function seedDoc(world: World, relPath: string, fmLines: string[] | null, body: string) {
  const markdown = fmLines === null ? body : `---\n${fmLines.join("\n")}\n---\n${body}`;
  const created = world.engine.createVaultDoc({ relPath, content: markdown, actorId: "owner" });
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error(`createVaultDoc failed: ${created.code}`);
  return { docId: created.data.docId, markdown, body };
}

interface CapturedResponse {
  status: number;
  ok: boolean;
  data: unknown;
  error: unknown;
}

async function dispatchRoute(
  world: World,
  method: string,
  subpath: string,
  body: Record<string, unknown> = {},
): Promise<{ handled: boolean; responses: CapturedResponse[] }> {
  const responses: CapturedResponse[] = [];
  const rctx = {
    req: {},
    res: {},
    peer: undefined,
    method,
    subpath,
    seg: [],
    sp: new URLSearchParams(),
    isOwner: true,
    deps: {
      prefix: "/superfish/api",
      engine: world.engine,
      ctx: {},
      outbox: {},
      controlDb: world.storage.controlDb,
    },
    engine: world.engine,
    outbox: {},
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    envelope: (okValue: boolean, data: unknown, error: unknown) => ({ ok: okValue, data, error }),
    sendJson: (status: number, okValue: boolean, data: unknown, error: unknown) => {
      responses.push({ status, ok: okValue, data, error });
    },
    denyOwnerRequired: () => {
      responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED" } });
    },
    requireOwner: () => true,
    respondDomain: async () => undefined,
    actorFromBody: () => "human:owner",
    panelAttribution: (_owner: boolean, actor: string) => ({
      actorId: actor,
      actorKind: "human",
      attribution: { recordedBy: "panel" },
    }),
  } as unknown as RouteContext;
  const handled = await handleN1KnowledgeBotRoutes(rctx);
  return { handled, responses };
}

const BODY_TWO_PARAS = "第一段正文：雾从海面升起。\n\n第二段正文：灯塔亮了起来。";

function baseReaderDto(overrides: Partial<ReaderItemDto> = {}): ReaderItemDto {
  return {
    id: "doc:base",
    side: "knowledge",
    title: "基础文档",
    bodyMarkdown: "DTO 正文内容",
    editBodyMarkdown: "DTO 编辑底稿",
    canEdit: true,
    version: 3,
    sha256: "a".repeat(64),
    updatedAt: "2026-12-31T12:00:00.000Z",
    ...overrides,
  };
}

function baseKnowledgeDoc(overrides: Partial<KnowledgeDoc> = {}): KnowledgeDoc {
  return {
    id: "base",
    folderId: "root",
    title: "原文档标题",
    version: 2,
    content: "doc 原正文",
    editContent: "doc 原编辑稿",
    canEdit: true,
    updatedLabel: "2026-12-31 11:00",
    sourceLink: "笔记/base.md",
    versions: [],
    ...overrides,
  };
}

describe("后端 docItem 从 Vault detail.frontmatter 读取配图字段（真实落盘链路）", () => {
  it("camelCase figureAsset/figureCaption（artworkV1）透传到 getReaderItem，且不进入正文与编辑底稿", async () => {
    const world = makeWorld();
    const { docId, markdown } = seedDoc(
      world,
      "海雾/手记一.md",
      ["figureAsset: artworkV1", "figureCaption: 海雾主题水彩配图"],
      `\n${BODY_TWO_PARAS}\n`,
    );

    const item: N1ReaderItem & { editBodyMarkdown?: string } = await world.service.getReaderItem(`doc:${docId}`);
    expect(item.figureAsset).toBe("artworkV1");
    expect(item.figureCaption).toBe("海雾主题水彩配图");
    expect(item.bodyMarkdown).toBe(BODY_TWO_PARAS);
    expect(item.bodyMarkdown).not.toContain("figureAsset");
    expect(item.bodyMarkdown).not.toContain("---");
    expect(item.editBodyMarkdown).toBe(toLfText(extractVaultBodyText(markdown)));
    expect(item.editBodyMarkdown).not.toContain("figureAsset");
    expect(item.canEdit).toBe(true);
  });

  it("snake_case figure_asset/figure_caption（artworkV2）同样读取，forEdit=false 时也透传配图", async () => {
    const world = makeWorld();
    const { docId } = seedDoc(
      world,
      "海雾/手记二.md",
      ["figure_asset: artworkV2", "figure_caption: 第二版海雾图注"],
      BODY_TWO_PARAS,
    );

    const editItem: N1ReaderItem & { editBodyMarkdown?: string } = await world.service.getReaderItem(`doc:${docId}`, {
      forEdit: true,
    });
    expect(editItem.figureAsset).toBe("artworkV2");
    expect(editItem.figureCaption).toBe("第二版海雾图注");
    expect(editItem.canEdit).toBe(true);
    expect(typeof editItem.editBodyMarkdown).toBe("string");

    const readOnlyItem: N1ReaderItem & { editBodyMarkdown?: string } = await world.service.getReaderItem(`doc:${docId}`, {
      forEdit: false,
    });
    expect(readOnlyItem.figureAsset).toBe("artworkV2");
    expect(readOnlyItem.figureCaption).toBe("第二版海雾图注");
    // canEdit 公式（presence !== 'missing' && (!forEdit || editBodyMarkdown !== undefined)）保持原语义。
    expect(readOnlyItem.canEdit).toBe(true);
    expect(readOnlyItem.editBodyMarkdown).toBeUndefined();
  });

  it("camelCase 与 snake_case 同时存在时 camelCase 优先；camelCase 非法时不回退到 snake_case 掩盖", async () => {
    const world = makeWorld();
    const bothValid = seedDoc(
      world,
      "优先级/都合法.md",
      ["figureAsset: artworkV2", "figure_asset: artworkV1"],
      BODY_TWO_PARAS,
    );
    const camelInvalid = seedDoc(
      world,
      "优先级/驼峰非法.md",
      ["figureAsset: artworkV3", "figure_asset: artworkV1"],
      BODY_TWO_PARAS,
    );

    const itemA = await world.service.getReaderItem(`doc:${bothValid.docId}`);
    expect(itemA.figureAsset).toBe("artworkV2");

    const itemB = await world.service.getReaderItem(`doc:${camelInvalid.docId}`);
    expect("figureAsset" in itemB).toBe(false);
    expect(itemB.figureAsset).toBeUndefined();
  });

  it("非法枚举值（artworkV3、大小写不符、非枚举词）一律忽略且不下发 figureAsset 字段", async () => {
    const world = makeWorld();
    const invalidValues = ["artworkV3", "ARTWORKV1", "ArtworkV2", "artwork", "V1"];
    for (const [idx, bad] of invalidValues.entries()) {
      const { docId } = seedDoc(world, `非法枚举/${idx}.md`, [`figureAsset: ${bad}`], BODY_TWO_PARAS);
      const item = await world.service.getReaderItem(`doc:${docId}`);
      expect("figureAsset" in item).toBe(false);
      expect(item.figureAsset).toBeUndefined();
      expect(item.bodyMarkdown).toBe(BODY_TWO_PARAS);
    }
  });

  it("任意外部 URL、站内资源路径、协议相对 URL、data/base64 一律忽略", async () => {
    const world = makeWorld();
    const badUrls = [
      "https://evil.example.com/figure.png",
      "http://127.0.0.1:9000/a.webp",
      "//cdn.example.com/a.webp",
      "/superfish/api/v3/final-assets/r2-artwork-whale-v1.webp",
      "data:image/png;base64,AA",
    ];
    for (const [idx, bad] of badUrls.entries()) {
      const { docId } = seedDoc(
        world,
        `非法URL/${idx}.md`,
        [`figureAsset: "${bad}"`, "figureCaption: 图注本身合法"],
        BODY_TWO_PARAS,
      );
      const item = await world.service.getReaderItem(`doc:${docId}`);
      expect("figureAsset" in item).toBe(false);
      expect(item.figureAsset).toBeUndefined();
      // 配图字段不含 URL；图注按自身规则独立校验（普通字符串合法即可）。
      expect(item.figureCaption).toBe("图注本身合法");
      expect(JSON.stringify(item.figureAsset ?? null)).not.toContain(bad);
    }
  });

  it("YAML 列表或空值形式的 figureAsset 不是枚举字符串，一律忽略", async () => {
    const world = makeWorld();
    const listForm = seedDoc(world, "列表资产/数组.md", ["figureAsset: [artworkV1]"], BODY_TWO_PARAS);
    const emptyForm = seedDoc(world, "列表资产/空值.md", ["figureAsset:"], BODY_TWO_PARAS);

    for (const docId of [listForm.docId, emptyForm.docId]) {
      const item = await world.service.getReaderItem(`doc:${docId}`);
      expect("figureAsset" in item).toBe(false);
      expect(item.figureAsset).toBeUndefined();
    }
  });

  it("缺省（无 figure 字段或无 frontmatter）的文档不下发配图字段，也不给所有文档硬塞图", async () => {
    const world = makeWorld();
    const withOtherFm = seedDoc(world, "普通文档/有头.md", ["tags: [海雾]", "title: 普通标题"], BODY_TWO_PARAS);
    const noFm = seedDoc(world, "普通文档/无头.md", null, BODY_TWO_PARAS);

    for (const { docId } of [withOtherFm, noFm]) {
      const item = await world.service.getReaderItem(`doc:${docId}`);
      expect("figureAsset" in item).toBe(false);
      expect("figureCaption" in item).toBe(false);

      const summaryDoc = mapVaultSummary({
        docId,
        relPath: `普通文档/${docId}.md`,
        title: item.title,
        currentVersion: 1,
      });
      expect(summaryDoc.figureAsset).toBeUndefined();

      const hydrated = applyReaderItemToDoc(summaryDoc, item);
      expect("figureAsset" in hydrated).toBe(false);
      expect("figureCaption" in hydrated).toBe(false);
      // KnowledgeLens.tsx:789 showFigure 判定保持 falsy，不触发配图块。
      expect(Boolean(hydrated.figureAsset)).toBe(false);
      expect(hydrated.content).toBe(BODY_TWO_PARAS);
    }
  });

  it("图注普通字符串规整：折叠换行与连续空白、去首尾空白", async () => {
    const world = makeWorld();
    const blockCaption = seedDoc(
      world,
      "图注/多行.md",
      ["figureAsset: artworkV1", "figure_caption: |", "  海雾清晨", "  灯塔与鲸"],
      BODY_TWO_PARAS,
    );
    const spacesCaption = seedDoc(
      world,
      "图注/空白.md",
      ["figureAsset: artworkV1", 'figureCaption: "  海雾   灯塔  "'],
      BODY_TWO_PARAS,
    );

    const itemA = await world.service.getReaderItem(`doc:${blockCaption.docId}`);
    expect(itemA.figureCaption).toBe("海雾清晨 灯塔与鲸");

    const itemB = await world.service.getReaderItem(`doc:${spacesCaption.docId}`);
    expect(itemB.figureCaption).toBe("海雾 灯塔");
  });

  it("图注长度边界：恰好上限原样保留，超长严格截断到上限码元数以内", async () => {
    const world = makeWorld();
    expect(N1_FIGURE_CAPTION_MAX).toBe(120);
    const exact = "图".repeat(N1_FIGURE_CAPTION_MAX);
    const overlong = "雾".repeat(N1_FIGURE_CAPTION_MAX + 80);
    const exactDoc = seedDoc(world, "图注/恰好上限.md", ["figureAsset: artworkV2", `figureCaption: ${exact}`], BODY_TWO_PARAS);
    const longDoc = seedDoc(world, "图注/超长.md", ["figureAsset: artworkV2", `figureCaption: ${overlong}`], BODY_TWO_PARAS);

    const exactItem = await world.service.getReaderItem(`doc:${exactDoc.docId}`);
    expect(exactItem.figureCaption).toBe(exact);
    expect(exactItem.figureCaption?.length).toBe(N1_FIGURE_CAPTION_MAX);

    const longItem = await world.service.getReaderItem(`doc:${longDoc.docId}`);
    expect(longItem.figureCaption).toBe(overlong.slice(0, N1_FIGURE_CAPTION_MAX));
    expect(longItem.figureCaption!.length).toBeLessThanOrEqual(N1_FIGURE_CAPTION_MAX);
  });

  it("图注码点安全：截断边界落在 emoji 代理对中间时不产生孤立代理项", async () => {
    const world = makeWorld();
    const { docId } = seedDoc(
      world,
      "图注/代理对.md",
      ["figureAsset: artworkV1", `figureCaption: ${"图".repeat(N1_FIGURE_CAPTION_MAX - 1)}😀尾`],
      BODY_TWO_PARAS,
    );
    const item = await world.service.getReaderItem(`doc:${docId}`);
    const caption = item.figureCaption ?? "";
    expect(caption).toBe("图".repeat(N1_FIGURE_CAPTION_MAX - 1));
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(caption)).toBe(false);
    expect(caption.length).toBeLessThanOrEqual(N1_FIGURE_CAPTION_MAX);
  });

  it("空白图注与 YAML 列表图注被忽略并省略字段，界面 alt 回退默认值", async () => {
    const world = makeWorld();
    const blank = seedDoc(world, "图注/纯空白.md", ["figureAsset: artworkV1", 'figureCaption: "   "'], BODY_TWO_PARAS);
    const listCap = seedDoc(world, "图注/列表.md", ["figureAsset: artworkV1", "figureCaption: [图注甲, 图注乙]"], BODY_TWO_PARAS);

    for (const { docId } of [blank, listCap]) {
      const item = await world.service.getReaderItem(`doc:${docId}`);
      expect(item.figureAsset).toBe("artworkV1");
      expect("figureCaption" in item).toBe(false);
      expect(item.figureCaption ?? "海雾主题水彩配图").toBe("海雾主题水彩配图");
    }
  });

  it("非字符串 frontmatter 值（number/boolean/object/array/null）对 figureAsset 与 figureCaption 全部忽略", async () => {
    const nonStrings: unknown[] = [12345, 0, true, false, null, { text: "图注" }, ["artworkV1"], ["图注"]];
    for (const [idx, value] of nonStrings.entries()) {
      const detail = {
        docId: `mock-${idx}`,
        rootFingerprint: "root",
        relPath: `mock/${idx}.md`,
        title: "模拟文档",
        currentVersion: 1,
        presence: "present",
        aiVisible: true,
        brokenLinkCount: 0,
        updatedAt: "2026-12-31T12:00:00.000Z",
        body: BODY_TWO_PARAS,
        frontmatter: { figureAsset: value, figureCaption: value },
        contentSha256: "b".repeat(64),
        outgoingLinks: [],
        backlinks: [],
      };
      const stubEngine = {
        getVaultDocDetail: (id: string) => (id === detail.docId ? { ok: true, data: detail, effects: [] } : { ok: false, code: "NOT_FOUND", message: "not found" }),
      };
      const service = new N1KnowledgeService(stubEngine as never);
      const item = await service.getReaderItem(`doc:${detail.docId}`);
      expect("figureAsset" in item).toBe(false);
      expect("figureCaption" in item).toBe(false);
      expect(item.figureAsset).toBeUndefined();
      expect(item.figureCaption).toBeUndefined();
    }
  });
});

describe("真实 HTTP 路由 DTO → ReaderItemDto → KnowledgeDoc 端到端链路", () => {
  it("GET /n1/knowledge/items/:id 返回 JSON 经 JSON 序列化往返后由 applyReaderItemToDoc 水合出配图与正文", async () => {
    const world = makeWorld();
    const { docId, markdown, body } = seedDoc(
      world,
      "海雾/端到端.md",
      ["figure_asset: artworkV2", "figure_caption: 雾中灯塔与鲸"],
      BODY_TWO_PARAS,
    );

    const { handled, responses } = await dispatchRoute(
      world,
      "GET",
      `/n1/knowledge/items/${encodeURIComponent(`doc:${docId}`)}`,
    );
    expect(handled).toBe(true);
    expect(responses).toHaveLength(1);
    expect(responses[0]!.status).toBe(200);
    expect(responses[0]!.ok).toBe(true);

    const dto = JSON.parse(JSON.stringify(responses[0]!.data)) as ReaderItemDto;
    expect(dto.figureAsset).toBe("artworkV2");
    expect(dto.figureCaption).toBe("雾中灯塔与鲸");

    const summaryDoc = mapVaultSummary({
      docId,
      relPath: "海雾/端到端.md",
      title: "海雾手记",
      currentVersion: 1,
    });
    const hydrated = applyReaderItemToDoc(summaryDoc, dto);
    expect(hydrated.figureAsset).toBe("artworkV2");
    expect(hydrated.figureCaption).toBe("雾中灯塔与鲸");
    expect(hydrated.content).toBe(body);
    expect(hydrated.content).not.toContain("figure_asset");
    expect(hydrated.editContent).toBe(toLfText(extractVaultBodyText(markdown)));
    expect(hydrated.editContent).not.toContain("figure_asset");
    expect(hydrated.canEdit).toBe(true);
    expect(hydrated.loaded).toBe(true);
    expect(hydrated.version).toBe(1);
    expect(hydrated.baseSha256).toBe(dto.sha256);
  });

  it("PUT 正文编辑保存后接口仍返回原 frontmatter 配图，前端水合更新正文且保留图注与配图", async () => {
    const world = makeWorld();
    const { docId } = seedDoc(
      world,
      "海雾/编辑保留.md",
      ["figureAsset: artworkV1", "figureCaption: 保存前图注"],
      `\n${BODY_TWO_PARAS}\n`,
    );

    const before = await dispatchRoute(world, "GET", `/n1/knowledge/items/${encodeURIComponent(`doc:${docId}`)}`);
    const beforeDto = JSON.parse(JSON.stringify(before.responses[0]!.data)) as ReaderItemDto;
    const initialDoc = applyReaderItemToDoc(
      mapVaultSummary({ docId, relPath: "海雾/编辑保留.md", title: "编辑保留", currentVersion: 1 }),
      beforeDto,
    );
    expect(initialDoc.figureAsset).toBe("artworkV1");

    const newBody = "第一段已修改：海雾散去。\n\n第二段已修改：新的正文段落。";
    const put = await dispatchRoute(world, "PUT", `/n1/knowledge/items/${encodeURIComponent(`doc:${docId}`)}`, {
      bodyMarkdown: newBody,
      expectedBase: { version: beforeDto.version, sha256: beforeDto.sha256 },
    });
    expect(put.responses[0]!.status).toBe(200);
    expect(put.responses[0]!.ok).toBe(true);

    const updatedDto = JSON.parse(JSON.stringify(put.responses[0]!.data)) as ReaderItemDto;
    expect(updatedDto.figureAsset).toBe("artworkV1");
    expect(updatedDto.figureCaption).toBe("保存前图注");
    expect(updatedDto.version).toBe((beforeDto.version ?? 1) + 1);

    const updatedDoc = applyReaderItemToDoc(initialDoc, updatedDto);
    expect(updatedDoc.figureAsset).toBe("artworkV1");
    expect(updatedDoc.figureCaption).toBe("保存前图注");
    expect(updatedDoc.content).toBe(newBody);
    expect(updatedDoc.editContent?.trim()).toBe(newBody);
    expect(updatedDoc.content).not.toContain("figureAsset");
    expect(updatedDoc.canEdit).toBe(true);
    expect(updatedDoc.version).toBe((initialDoc.version ?? 1) + 1);
    expect(updatedDoc.baseSha256).not.toBe(initialDoc.baseSha256);

    // 真正不含 bodyMarkdown 的部分 DTO（如局部元数据刷新）：仍保留 doc 当前配图与图注。
    const partialDoc = applyReaderItemToDoc(updatedDoc, { id: updatedDoc.id, title: "新标题" });
    expect(partialDoc.figureAsset).toBe("artworkV1");
    expect(partialDoc.figureCaption).toBe("保存前图注");
    expect(partialDoc.title).toBe("新标题");
    expect(partialDoc.content).toBe(newBody);

    // 带 bodyMarkdown（string）但省略配图字段的是完整 reader：即使正文相同也必须清掉旧图与旧图注。
    const fullWithoutFigure = applyReaderItemToDoc(updatedDoc, { id: updatedDoc.id, title: "新标题", bodyMarkdown: newBody });
    expect(fullWithoutFigure.figureAsset).toBeUndefined();
    expect("figureAsset" in fullWithoutFigure).toBe(false);
    expect(fullWithoutFigure.figureCaption).toBeUndefined();
    expect("figureCaption" in fullWithoutFigure).toBe(false);
    expect(fullWithoutFigure.title).toBe("新标题");
    expect(fullWithoutFigure.content).toBe(newBody);
  });

  it("完整 reader 外部修改删除 figureAsset 后重新加载（加载最新/外部更新）：旧图与旧图注彻底清掉且不残留自有键", async () => {
    const world = makeWorld();
    const { docId } = seedDoc(
      world,
      "海雾/外部删图.md",
      ["figureAsset: artworkV1", "figureCaption: 外部删除前的旧图注"],
      `\n${BODY_TWO_PARAS}\n`,
    );

    const before = await dispatchRoute(world, "GET", `/n1/knowledge/items/${encodeURIComponent(`doc:${docId}`)}`);
    const beforeDto = JSON.parse(JSON.stringify(before.responses[0]!.data)) as ReaderItemDto;
    const initialDoc = applyReaderItemToDoc(
      mapVaultSummary({ docId, relPath: "海雾/外部删图.md", title: "外部删图", currentVersion: 1 }),
      beforeDto,
    );
    expect(initialDoc.figureAsset).toBe("artworkV1");
    expect(initialDoc.figureCaption).toBe("外部删除前的旧图注");

    // 模拟用户在磁盘/外部把 frontmatter 配图整段删掉（正文也一并改掉），后端 docItem 将省略 figure 字段。
    const nextMarkdown = `---\ntags: [海雾]\n---\n${BODY_TWO_PARAS}\n`;
    const updated = world.engine.updateVaultDocContent(
      docId,
      { baseSha256: initialDoc.baseSha256!, content: nextMarkdown, mode: "source" },
      "owner",
    );
    expect(updated.ok).toBe(true);

    const after = await dispatchRoute(world, "GET", `/n1/knowledge/items/${encodeURIComponent(`doc:${docId}`)}`);
    const afterDto = JSON.parse(JSON.stringify(after.responses[0]!.data)) as ReaderItemDto;
    expect(typeof afterDto.bodyMarkdown).toBe("string");
    expect("figureAsset" in afterDto).toBe(false);
    expect("figureCaption" in afterDto).toBe(false);

    // 与 useKnowledgeVault.reloadCurrentDocFromServer 完全一致的调用形态。
    const reloaded = applyReaderItemToDoc({ ...initialDoc, baseSha256: undefined }, afterDto);
    expect(reloaded.figureAsset).toBeUndefined();
    expect("figureAsset" in reloaded).toBe(false);
    expect(reloaded.figureCaption).toBeUndefined();
    expect("figureCaption" in reloaded).toBe(false);
    expect(Boolean(reloaded.figureAsset)).toBe(false);
    expect(reloaded.content).toBe(BODY_TWO_PARAS);
    expect(reloaded.content).not.toContain("figureAsset");
    expect(reloaded.editContent).toBe(toLfText(extractVaultBodyText(nextMarkdown)));
    expect(reloaded.canEdit).toBe(true);
    expect(reloaded.version).toBeGreaterThan(initialDoc.version);
  });

  it("完整 reader 外部把 V1+图注 改成无图注 V2 后重新加载：换成 V2 且不沿用旧图注", async () => {
    const world = makeWorld();
    const { docId } = seedDoc(
      world,
      "海雾/外部换V2.md",
      ["figureAsset: artworkV1", "figureCaption: V1旧图注"],
      BODY_TWO_PARAS,
    );

    const before = await dispatchRoute(world, "GET", `/n1/knowledge/items/${encodeURIComponent(`doc:${docId}`)}`);
    const beforeDto = JSON.parse(JSON.stringify(before.responses[0]!.data)) as ReaderItemDto;
    const initialDoc = applyReaderItemToDoc(
      mapVaultSummary({ docId, relPath: "海雾/外部换V2.md", title: "外部换V2", currentVersion: 1 }),
      beforeDto,
    );
    expect(initialDoc.figureAsset).toBe("artworkV1");
    expect(initialDoc.figureCaption).toBe("V1旧图注");

    const nextMarkdown = `---\nfigureAsset: artworkV2\n---\n${BODY_TWO_PARAS}\n`;
    const updated = world.engine.updateVaultDocContent(
      docId,
      { baseSha256: initialDoc.baseSha256!, content: nextMarkdown, mode: "source" },
      "owner",
    );
    expect(updated.ok).toBe(true);

    const after = await dispatchRoute(world, "GET", `/n1/knowledge/items/${encodeURIComponent(`doc:${docId}`)}`);
    const afterDto = JSON.parse(JSON.stringify(after.responses[0]!.data)) as ReaderItemDto;
    expect(afterDto.figureAsset).toBe("artworkV2");
    expect("figureCaption" in afterDto).toBe(false);

    const reloaded = applyReaderItemToDoc(initialDoc, afterDto);
    expect(reloaded.figureAsset).toBe("artworkV2");
    expect(reloaded.figureCaption).toBeUndefined();
    expect("figureCaption" in reloaded).toBe(false);
    expect(reloaded.content).toBe(BODY_TWO_PARAS);
  });

  it("完整 reader 外部把 figureAsset 改成非法 URL / 非法枚举后重新加载：不回退旧图、绝不写入非法值且正文不变", async () => {
    const world = makeWorld();
    for (const [idx, bad] of ["https://evil.example.com/reload.png", "artworkV3", "ARTWORKV1"].entries()) {
      const { docId } = seedDoc(
        world,
        `外部改坏/${idx}.md`,
        ["figureAsset: artworkV1", "figureCaption: 原本合法图注"],
        BODY_TWO_PARAS,
      );
      const before = await dispatchRoute(world, "GET", `/n1/knowledge/items/${encodeURIComponent(`doc:${docId}`)}`);
      const beforeDto = JSON.parse(JSON.stringify(before.responses[0]!.data)) as ReaderItemDto;
      const initialDoc = applyReaderItemToDoc(
        mapVaultSummary({ docId, relPath: `外部改坏/${idx}.md`, title: "外部改坏", currentVersion: 1 }),
        beforeDto,
      );
      expect(initialDoc.figureAsset).toBe("artworkV1");

      const nextMarkdown = `---\nfigureAsset: "${bad}"\n---\n${BODY_TWO_PARAS}\n`;
      const updated = world.engine.updateVaultDocContent(
        docId,
        { baseSha256: initialDoc.baseSha256!, content: nextMarkdown, mode: "source" },
        "owner",
      );
      expect(updated.ok).toBe(true);

      const after = await dispatchRoute(world, "GET", `/n1/knowledge/items/${encodeURIComponent(`doc:${docId}`)}`);
      const afterDto = JSON.parse(JSON.stringify(after.responses[0]!.data)) as ReaderItemDto;
      expect("figureAsset" in afterDto).toBe(false);

      const reloaded = applyReaderItemToDoc(initialDoc, afterDto);
      expect(reloaded.figureAsset).toBeUndefined();
      expect("figureAsset" in reloaded).toBe(false);
      expect(JSON.stringify(reloaded)).not.toContain(bad);
      expect(reloaded.content).toBe(BODY_TWO_PARAS);
      expect(reloaded.canEdit).toBe(true);
    }
  });
});

describe("applyReaderItemToDoc 完整 reader 与部分 DTO 分支映射语义", () => {
  it("完整 reader：item 提供合法 artworkV1 / artworkV2 与非空图注时映射到 KnowledgeDoc 并覆盖旧值", () => {
    const doc = baseKnowledgeDoc({ figureAsset: "artworkV1", figureCaption: "旧图注" });
    const v1 = applyReaderItemToDoc(baseKnowledgeDoc(), baseReaderDto({ figureAsset: "artworkV1", figureCaption: "图一" }));
    expect(v1.figureAsset).toBe("artworkV1");
    expect(v1.figureCaption).toBe("图一");

    const v2 = applyReaderItemToDoc(doc, baseReaderDto({ figureAsset: "artworkV2", figureCaption: "图二" }));
    expect(v2.figureAsset).toBe("artworkV2");
    expect(v2.figureCaption).toBe("图二");
  });

  it("完整 reader（bodyMarkdown 为 string，含空串）未提供 figureAsset 时必须清掉 doc 旧图，不回退旧值", () => {
    const doc = baseKnowledgeDoc({ figureAsset: "artworkV2", figureCaption: "已有图注" });
    const result = applyReaderItemToDoc(doc, baseReaderDto());
    expect(result.figureAsset).toBeUndefined();
    expect("figureAsset" in result).toBe(false);
    expect(result.figureCaption).toBeUndefined();
    expect("figureCaption" in result).toBe(false);
    expect(result.content).toBe("DTO 正文内容");
    expect(result.editContent).toBe("DTO 编辑底稿");

    // bodyMarkdown 为空串同样是完整 reader 文档，不能被当成部分 DTO 而保留旧图。
    const emptyBody = applyReaderItemToDoc(doc, baseReaderDto({ bodyMarkdown: "", figureAsset: undefined }));
    expect(emptyBody.content).toBe("");
    expect(emptyBody.figureAsset).toBeUndefined();
    expect("figureAsset" in emptyBody).toBe(false);
    expect(emptyBody.figureCaption).toBeUndefined();
    expect("figureCaption" in emptyBody).toBe(false);
  });

  it("完整 reader 未提供配图且 doc 无配图时不凭空补图（不产生 figureAsset/figureCaption 自有键）", () => {
    const doc = baseKnowledgeDoc();
    const result = applyReaderItemToDoc(doc, baseReaderDto());
    expect("figureAsset" in result).toBe(false);
    expect("figureCaption" in result).toBe(false);
    expect(result.figureAsset).toBeUndefined();
    expect(result.figureCaption).toBeUndefined();
  });

  it("完整 reader 只给新 figureAsset 未给图注时映射新配图且不保留 doc 旧图注（切换无图注 V2 不回退）", () => {
    const doc = baseKnowledgeDoc({ figureAsset: "artworkV1", figureCaption: "沿用原图注" });
    const result = applyReaderItemToDoc(doc, baseReaderDto({ figureAsset: "artworkV2" }));
    expect(result.figureAsset).toBe("artworkV2");
    expect(result.figureCaption).toBeUndefined();
    expect("figureCaption" in result).toBe(false);
  });

  it("完整 reader 运行时混入非法 figureAsset（任意 URL / artworkV3 / 非字符串）一律置 undefined 且不写入、不回退旧图", () => {
    const badValues: unknown[] = [
      "https://evil.example.com/steal.png",
      "http://127.0.0.1:9000/a.webp",
      "//cdn.example.com/a.webp",
      "/superfish/api/v3/final-assets/other.webp",
      "data:image/png;base64,AA",
      "artworkV3",
      "ARTWORKV1",
      "",
      42,
      ["artworkV1"],
      { url: "https://evil.example.com" },
      null,
    ];
    for (const bad of badValues) {
      const pollutedDto = { ...baseReaderDto(), figureAsset: bad } as unknown as ReaderItemDto;
      const cleanResult = applyReaderItemToDoc(baseKnowledgeDoc(), pollutedDto);
      expect(cleanResult.figureAsset).toBeUndefined();
      expect("figureAsset" in cleanResult).toBe(false);

      const existingDoc = baseKnowledgeDoc({ figureAsset: "artworkV2", figureCaption: "旧图注" });
      const notKept = applyReaderItemToDoc(existingDoc, pollutedDto);
      expect(notKept.figureAsset).toBeUndefined();
      expect("figureAsset" in notKept).toBe(false);
      expect(notKept.figureCaption).toBeUndefined();
      expect(JSON.stringify(notKept)).not.toContain("evil.example.com");
      expect(notKept.content).toBe("DTO 正文内容");
    }
  });

  it("完整 reader 的 figureCaption 只有非空字符串才保留：空串/纯空白/非字符串/缺省一律 undefined，不回退旧图注", () => {
    const doc = baseKnowledgeDoc({ figureAsset: "artworkV1", figureCaption: "原图注" });
    const invalidCaptions: unknown[] = [undefined, "", "   ", "\n\t  ", 123, null, false, ["图注"], { text: "图注" }];
    for (const cap of invalidCaptions) {
      const dto = { ...baseReaderDto({ figureAsset: "artworkV1" }), figureCaption: cap } as unknown as ReaderItemDto;
      const result = applyReaderItemToDoc(doc, dto);
      expect(result.figureAsset).toBe("artworkV1");
      expect(result.figureCaption).toBeUndefined();
      expect("figureCaption" in result).toBe(false);
    }

    const kept = applyReaderItemToDoc(doc, baseReaderDto({ figureAsset: "artworkV1", figureCaption: "新图注" }));
    expect(kept.figureCaption).toBe("新图注");
  });

  it("部分 DTO（bodyMarkdown 非 string）保留 doc 原 figureAsset 与 figureCaption，无图文档也不硬塞图", () => {
    const doc = baseKnowledgeDoc({ figureAsset: "artworkV2", figureCaption: "已有图注" });
    const partial = applyReaderItemToDoc(doc, { id: doc.id, title: "局部标题", updatedAt: "2026-12-31T13:00:00.000Z" });
    expect(partial.figureAsset).toBe("artworkV2");
    expect(partial.figureCaption).toBe("已有图注");
    expect(partial.title).toBe("局部标题");
    expect(partial.content).toBe(doc.content);

    // bodyMarkdown 显式为 undefined 或运行时非字符串同样走部分 DTO 分支：保留 doc 原值，不被半包字段污染。
    for (const bodyMarkdown of [undefined, null, 123] as unknown[]) {
      const dto = { id: doc.id, bodyMarkdown, figureAsset: "artworkV1", figureCaption: "" } as unknown as ReaderItemDto;
      const result = applyReaderItemToDoc(doc, dto);
      expect(result.figureAsset).toBe("artworkV2");
      expect(result.figureCaption).toBe("已有图注");
    }

    const cleanPartial = applyReaderItemToDoc(baseKnowledgeDoc(), { id: "base", title: "只改标题" });
    expect("figureAsset" in cleanPartial).toBe(false);
    expect("figureCaption" in cleanPartial).toBe(false);
  });

  it("正文、编辑底稿、canEdit、version、sha256 语义不受配图分支与新增配图字段影响", () => {
    const scenarios: Array<{ doc: KnowledgeDoc; item: ReaderItemDto }> = [
      {
        doc: baseKnowledgeDoc({ content: "C0", editContent: "E0", canEdit: true, figureAsset: "artworkV2", figureCaption: "D注" }),
        item: baseReaderDto({ bodyMarkdown: "B1", editBodyMarkdown: "E1", canEdit: true }),
      },
      {
        doc: baseKnowledgeDoc({ content: "C0", editContent: "E0", canEdit: true, figureAsset: "artworkV1" }),
        item: baseReaderDto({ bodyMarkdown: "B2", editBodyMarkdown: undefined, canEdit: false }),
      },
      {
        // 部分 DTO（bodyMarkdown undefined）：保留 doc 原配图字段。
        doc: baseKnowledgeDoc({ content: "C0", editContent: "E0", canEdit: true, figureAsset: "artworkV2", figureCaption: "部分保留" }),
        item: baseReaderDto({ bodyMarkdown: undefined, editBodyMarkdown: undefined, canEdit: undefined }),
      },
      {
        doc: baseKnowledgeDoc({ content: "C0", editContent: undefined, canEdit: false }),
        item: baseReaderDto({ bodyMarkdown: "B4", editBodyMarkdown: undefined, canEdit: true, title: undefined }),
      },
      {
        doc: baseKnowledgeDoc({ content: "C0", editContent: "E0", canEdit: true }),
        item: baseReaderDto({ bodyMarkdown: "", editBodyMarkdown: "", canEdit: true }),
      },
    ];

    for (const { doc, item } of scenarios) {
      const isFullReader = typeof item.bodyMarkdown === "string";
      const withoutFigure = applyReaderItemToDoc(doc, item);
      const withFigure = applyReaderItemToDoc(doc, {
        ...item,
        figureAsset: "artworkV1",
        figureCaption: "说明文字",
      });

      if (isFullReader) {
        expect(withoutFigure.figureAsset).toBeUndefined();
        expect("figureAsset" in withoutFigure).toBe(false);
        expect(withoutFigure.figureCaption).toBeUndefined();
        expect("figureCaption" in withoutFigure).toBe(false);
        expect(withFigure.figureAsset).toBe("artworkV1");
        expect(withFigure.figureCaption).toBe("说明文字");
      } else {
        expect(withoutFigure.figureAsset).toBe(doc.figureAsset);
        expect(withoutFigure.figureCaption).toBe(doc.figureCaption);
        expect(withFigure.figureAsset).toBe(doc.figureAsset);
        expect(withFigure.figureCaption).toBe(doc.figureCaption);
      }

      const { figureAsset: _fa1, figureCaption: _fc1, ...restWithoutFigure } = withoutFigure;
      const { figureAsset: _fa2, figureCaption: _fc2, ...restWithFigure } = withFigure;
      expect(restWithFigure).toStrictEqual(restWithoutFigure);
      expect(withFigure.content).toBe(item.bodyMarkdown ?? doc.content);
      expect(withoutFigure.content).toBe(item.bodyMarkdown ?? doc.content);
    }

    // 显式钉住几条关键编辑语义，防止未来回退：
    expect(applyReaderItemToDoc(baseKnowledgeDoc(), baseReaderDto({ editBodyMarkdown: "X", canEdit: false }))).toMatchObject({
      editContent: "X",
      canEdit: true,
    });
    expect(
      applyReaderItemToDoc(baseKnowledgeDoc(), baseReaderDto({ editBodyMarkdown: undefined, canEdit: false })),
    ).toMatchObject({
      editContent: undefined,
      canEdit: false,
    });
  });
});

describe("N1ReaderItem 与 ReaderItemDto 可选字段契约一致", () => {
  it("同一对象可同时满足 N1ReaderItem 与 ReaderItemDto 的 figureAsset/figureCaption 类型", () => {
    const item: N1ReaderItem = {
      id: "doc:contract",
      side: "knowledge",
      title: "契约",
      category: "文档",
      versionLabel: "v1",
      directory: "根目录",
      bodyMarkdown: "正文",
      relatedIds: [],
      relatedTitles: [],
      tags: [],
      sourceFilePath: null,
      sourceSessionId: null,
      sourceSessionTitle: null,
      provenanceText: null,
      updatedAt: "2026-12-31T12:00:00.000Z",
      canEdit: true,
      figureAsset: "artworkV1",
      figureCaption: "契约图注",
    };
    const dto: ReaderItemDto = item;
    const backAsset: N1ReaderItem["figureAsset"] = dto.figureAsset;
    const backCaption: N1ReaderItem["figureCaption"] = dto.figureCaption;
    expect(backAsset).toBe("artworkV1");
    expect(backCaption).toBe("契约图注");

    const omittedItem: N1ReaderItem = { ...item };
    delete omittedItem.figureAsset;
    delete omittedItem.figureCaption;
    const omittedDto: ReaderItemDto = omittedItem;
    expect(omittedDto.figureAsset).toBeUndefined();
    expect(omittedDto.figureCaption).toBeUndefined();
  });
});
