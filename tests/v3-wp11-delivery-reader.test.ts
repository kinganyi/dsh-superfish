// @vitest-environment jsdom
/**
 * 样板 1 `<DeliveryReader>` 审片与批注交互验收测试（jsdom + createElement）。
 * 只 mock `globalThis.fetch`，组件按契约请求并即时合并响应更新 UI。
 * 覆盖 Mandate 指定 5 组场景，并验证模拟 V4、当前帧命中高亮、Markdown 灯箱选框与浮窗共享状态。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeliveryReader } from "../src/client/delivery/DeliveryReader.tsx";
import { SafeMarkdownReader } from "../src/client/delivery/SafeMarkdownReader.tsx";
import type {
  Annotation,
  DeliveryDetail,
  KrCard,
  KrVersion,
  SheetData,
} from "../src/client/delivery/types.ts";

const API = "/superfish/api/v3";

function okEnvelope(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(status < 300 ? { ok: true, data, error: null, meta: { ts: "2026-12-25T00:00:00Z", durationMs: 1 } } : data),
    json: async () => data,
  } as unknown as Response;
}

interface CapturedCall {
  readonly url: string;
  readonly method: string;
  readonly body: Record<string, unknown> | null;
}

function setupFetchMock() {
  const calls: CapturedCall[] = [];
  const created: Annotation[] = [];
  let seq = 1000;
  const store: Annotation[] = [];

  const mock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(urlStr, "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ url: urlStr, method, body });

    if (method === "POST" && u.pathname.endsWith("/kr-annotations")) {
      const ann: Annotation = {
        annotationId: `ann_test_${++seq}`,
        krId: String(body?.krId),
        versionId: String(body?.versionId),
        kind: (body?.kind as Annotation["kind"]) ?? "text",
        ...(typeof body?.startSec === "number" ? { startSec: body.startSec } : {}),
        ...(typeof body?.endSec === "number" ? { endSec: body.endSec } : {}),
        ...(body?.region ? { region: body.region as Annotation["region"] } : {}),
        ...(typeof body?.sheet === "string" ? { sheet: body.sheet } : {}),
        ...(typeof body?.cell === "string" ? { cell: body.cell } : {}),
        body: String(body?.body ?? ""),
        mentions: Array.isArray(body?.mentions) ? (body?.mentions as string[]) : [],
        author: "owner",
        createdAt: "2026-12-25T01:40:00Z",
        verifiedByOwner: false,
      };
      store.push(ann);
      created.push(ann);
      const baseCount = ann.kind === "time" ? 3 : 0;
      const inVersionCreated = store.filter((a) => a.versionId === ann.versionId && a.kind === ann.kind).length;
      const count = ann.kind === "time" ? baseCount + inVersionCreated : inVersionCreated;
      return okEnvelope({ annotation: ann, annotationCount: count });
    }

    if (method === "POST" && u.pathname.endsWith("/kr-annotations/verdict")) {
      const id = String(body?.annotationId);
      const verdict = body?.verdict === "confirmed" ? "confirmed" : "rejected";
      const ann: Annotation = {
        annotationId: id,
        krId: "kr_video_v3",
        versionId: "ver_video_v3",
        kind: "text",
        body: id === "cmp_bgm" ? "BGM 在第 30 秒盖过人声" : `批注 ${id}`,
        mentions: [],
        author: "owner",
        createdAt: "2026-12-24T20:10:00Z",
        verifiedByOwner: verdict === "confirmed",
        ownerVerdict: verdict,
        ...(typeof body?.note === "string" ? { verdictNote: body.note } : {}),
      };
      return okEnvelope({ annotation: ann });
    }

    if (method === "POST" && u.pathname.endsWith("/kr-versions/simulate")) {
      const version: KrVersion = {
        versionId: "ver_video_v4",
        label: "V4",
        snapshotUrl: `${API}/seed-media/ep3_v4.mp4`,
        createdAt: "2026-12-25T01:41:00Z",
        changeNote: "作者模拟提交 V4：已处理开场、牌匾与袖口，BGM 未改",
        authorClaimResolved: 3,
        authorClaimTotal: 4,
      };
      return okEnvelope({
        version,
        compare: {
          fromVersionLabel: "V3",
          toVersionLabel: "V4",
          declaredDoneCount: 3,
          declaredOpenCount: 1,
          items: [
            { annotationId: "cmp_1", body: "开场黑场太长，前 2 秒要见人物眼睛", authorClaim: "declared_done", verifiedByOwner: false },
            { annotationId: "cmp_2", body: "此处牌匾字有 AI 乱码，重绘", authorClaim: "declared_done", verifiedByOwner: false },
            { annotationId: "cmp_3", body: "袖口纹样改成云雷纹", authorClaim: "declared_done", verifiedByOwner: false },
            { annotationId: "cmp_bgm", body: "BGM 在第 30 秒盖过人声", authorClaim: "open", verifiedByOwner: false },
          ],
        },
      });
    }

    if (method === "POST" && u.pathname.endsWith("/kr-decision")) {
      return okEnvelope({
        kr: {
          krId: String(body?.krId),
          title: "审片验收 KR",
          kind: "video",
          status: body?.decision === "accept" ? "accepted" : "rejected",
          streamId: "line_visual",
          streamName: "画面与镜头",
          ownerAgentName: "剪辑阿剪",
          versions: [],
          currentVersionId: "ver_video_v3",
          summaryText: "",
          annotationCount: 3,
        },
      });
    }

    if (method === "GET" && u.pathname.endsWith("/kr-detail")) {
      return okEnvelope(videoDetail());
    }

    return okEnvelope({ items: store });
  };

  return { mock, calls, created };
}

function makeKr(overrides: Partial<KrCard> = {}): KrCard {
  const versions: KrVersion[] = [
    { versionId: "ver_video_v1", label: "V1", snapshotUrl: `${API}/seed-media/ep3_v1.mp4`, createdAt: "2026-12-24T18:00:00Z", changeNote: "首版" },
    { versionId: "ver_video_v2", label: "V2", snapshotUrl: `${API}/seed-media/ep3_v2.mp4`, createdAt: "2026-12-24T19:00:00Z", changeNote: "修改片头" },
    { versionId: "ver_video_v3", label: "V3", snapshotUrl: `${API}/seed-media/ep3_v3.mp4`, posterUrl: `${API}/seed-media/poster_v3.png`, createdAt: "2026-12-24T20:00:00Z", changeNote: "V3 完整初剪" },
  ];
  return {
    krId: "kr_video_v3",
    title: "第 3 集 V3 初剪 · 42 秒",
    kind: "video",
    status: "pending_acceptance",
    streamId: "line_visual",
    streamName: "画面与镜头",
    ownerAgentName: "剪辑阿剪",
    versions,
    currentVersionId: "ver_video_v3",
    summaryText: "42 秒初剪",
    annotationCount: 3,
    ...overrides,
  };
}

function videoDetail(overrides: Partial<DeliveryDetail> = {}): DeliveryDetail {
  const kr = overrides.kr ?? makeKr();
  const annotations: Annotation[] = overrides.annotations ?? [
    { annotationId: "ann_v3_01", krId: kr.krId, versionId: "ver_video_v3", kind: "time", startSec: 12.5, body: "开场黑场太长，前 2 秒要见人物眼睛", author: "owner", mentions: [], createdAt: "2026-12-24T20:01:00Z", verifiedByOwner: false },
    { annotationId: "ann_v3_02", krId: kr.krId, versionId: "ver_video_v3", kind: "range", startSec: 24, endSec: 26.5, region: { x: 0.3, y: 0.2, w: 0.3, h: 0.2 }, body: "此处牌匾字有 AI 乱码，重绘", author: "owner", mentions: [], createdAt: "2026-12-24T20:02:00Z", verifiedByOwner: false },
    { annotationId: "ann_v3_03", krId: kr.krId, versionId: "ver_video_v3", kind: "text", body: "BGM 在第 30 秒盖过人声", author: "owner", mentions: [], createdAt: "2026-12-24T20:03:00Z", verifiedByOwner: false },
  ];
  return {
    kr,
    activeVersion: kr.versions.find((v) => v.versionId === kr.currentVersionId) ?? kr.versions[0]!,
    annotations,
    ...overrides,
  };
}

describe("样板 1 DeliveryReader 审片器与批注（WP11 / 样板1前端）", () => {
  let pauseSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("① 视频批注点击 00:12.5 触发 seek 与 pause；拖动/输入时间高亮锚点；新增 31.2 秒意见后列表与计数 +1", async () => {
    const { mock, calls } = setupFetchMock();
    vi.stubGlobal("fetch", mock);

    render(h(DeliveryReader, { detail: videoDetail(), apiBase: API }));

    const video = screen.getByTestId("reader-video") as HTMLVideoElement;
    video.currentTime = 3;
    expect(screen.getByTestId("annotation-count-number").textContent).toBe("3");
    expect(within(screen.getByTestId("annotation-list")).getAllByTestId(/^annotation-item-/)).toHaveLength(3);

    // 点击批注列表里的 00:12.5 -> currentTime=12.5 且调用 pause()
    const firstItem = screen.getByTestId("annotation-item-ann_v3_01");
    fireEvent.click(within(firstItem).getByText("00:12.5"));
    expect(video.currentTime).toBe(12.5);
    expect(pauseSpy).toHaveBeenCalled();
    expect(screen.getByTestId("video-current-time").textContent).toBe("00:12.5");

    // 手动输入时间到选段区间 00:24.0–00:26.5 内 -> 对应批注锚点高亮
    fireEvent.change(screen.getByLabelText("精确时间"), { target: { value: "00:25.0" } });
    fireEvent.click(screen.getByTestId("apply-video-time"));
    expect(video.currentTime).toBe(25);
    expect(screen.getByTestId("annotation-item-ann_v3_02").getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("timeline-marker-ann_v3_02").getAttribute("data-active")).toBe("true");

    // 切到 31.2 秒暂停并点「在此刻留意见」+ @混音负责人 -> 保存后列表 +1、计数 +1
    fireEvent.change(screen.getByLabelText("精确时间"), { target: { value: "31.2" } });
    fireEvent.click(screen.getByTestId("apply-video-time"));
    expect(video.currentTime).toBeCloseTo(31.2, 5);

    fireEvent.click(screen.getByTestId("comment-at-time"));
    expect(screen.getByTestId("annotation-anchor-time").textContent).toBe("00:31.2");

    const opinionText = "这里人声被配乐盖住，把人声拉高 3dB";
    fireEvent.change(screen.getByLabelText("批注意见内容"), { target: { value: opinionText } });
    fireEvent.click(screen.getByTestId("mention-chip-混音负责人"));
    fireEvent.click(screen.getByTestId("save-time-annotation"));

    await waitFor(() => expect(screen.getByTestId("annotation-count-number").textContent).toBe("4"));
    expect(within(screen.getByTestId("annotation-list")).getAllByTestId(/^annotation-item-/)).toHaveLength(4);
    expect(screen.getByTestId("annotation-count-number").getAttribute("data-count")).toBe("4");

    const postCalls = calls.filter((c) => c.method === "POST" && c.url.endsWith("/kr-annotations"));
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]!.body).toMatchObject({
      krId: "kr_video_v3",
      versionId: "ver_video_v3",
      kind: "time",
      startSec: 31.2,
      mentions: ["混音负责人"],
    });
    expect(String(postCalls[0]!.body?.body)).toContain(opinionText);
    expect(within(screen.getByTestId("annotation-list")).getByText(new RegExp(opinionText))).toBeTruthy();
  });

  it("② 图片 400% 缩放下鼠标拖拽选框保存归一化 region，跨缩放与重渲染按比例无损还原", async () => {
    const { mock, calls, created } = setupFetchMock();
    vi.stubGlobal("fetch", mock);

    const imgKr = makeKr({
      krId: "kr_image_character",
      title: "角色立绘设定稿 V2",
      kind: "image",
      versions: [
        { versionId: "ver_image_v1", label: "V1", snapshotUrl: `${API}/seed-media/char_v1.png`, createdAt: "2026-12-24T19:00:00Z", changeNote: "初稿" },
        { versionId: "ver_image_v2", label: "V2", snapshotUrl: `${API}/seed-media/char_v2.png`, createdAt: "2026-12-24T20:00:00Z", changeNote: "修订服饰" },
      ],
      currentVersionId: "ver_image_v2",
      annotationCount: 0,
    });
    const detail = videoDetail({ kr: imgKr, annotations: [] });

    const view = render(h(DeliveryReader, { detail, apiBase: API }));

    fireEvent.click(screen.getByRole("button", { name: "400%" }));
    expect(screen.getByTestId("image-scale-label").textContent).toBe("400%");
    expect(screen.getByTestId("image-annotator").getAttribute("data-scale")).toBe("400");

    const box = screen.getByTestId("image-canvas-box");
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 40,
      width: 800,
      height: 400,
      right: 900,
      bottom: 440,
      x: 100,
      y: 40,
      toJSON: () => ({}),
    } as DOMRect);

    // 选框区域：相对图片 0..1 坐标为 x=0.125, y=0.1, w=0.25, h=0.3
    fireEvent.mouseDown(box, { clientX: 200, clientY: 80 });
    fireEvent.mouseMove(box, { clientX: 400, clientY: 200 });
    fireEvent.mouseUp(box, { clientX: 400, clientY: 200 });

    expect(screen.getByTestId("image-region-form")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("选框批注意见"), { target: { value: "袖口纹样改成云雷纹" } });
    fireEvent.click(screen.getByTestId("save-region-annotation"));

    await waitFor(() => expect(created.length).toBe(1));
    const savedAnn = created[0]!;
    expect(savedAnn.body).toBe("袖口纹样改成云雷纹");
    expect(savedAnn.verifiedByOwner).toBe(false);

    const postCalls = calls.filter((c) => c.method === "POST" && c.url.endsWith("/kr-annotations"));
    expect(postCalls).toHaveLength(1);
    const reqRegion = postCalls[0]!.body?.region as { x: number; y: number; w: number; h: number };
    expect(reqRegion).toEqual({ x: 0.125, y: 0.1, w: 0.25, h: 0.3 });

    const savedBox = await screen.findByTestId(`region-box-${savedAnn.annotationId}`);
    expect(parseFloat(savedBox.style.left)).toBeCloseTo(12.5, 3);
    expect(parseFloat(savedBox.style.top)).toBeCloseTo(10, 3);
    expect(parseFloat(savedBox.style.width)).toBeCloseTo(25, 3);
    expect(parseFloat(savedBox.style.height)).toBeCloseTo(30, 3);

    // 切回 100% 与再次切 400% 后百分比还原一致
    fireEvent.click(screen.getByRole("button", { name: "100%" }));
    expect(screen.getByTestId("image-scale-label").textContent).toBe("100%");
    expect(parseFloat(savedBox.style.left)).toBeCloseTo(12.5, 3);
    expect(parseFloat(savedBox.style.width)).toBeCloseTo(25, 3);
    view.unmount();
    render(h(DeliveryReader, { detail: videoDetail({ kr: imgKr, annotations: [savedAnn] }), apiBase: API }));
    fireEvent.click(screen.getByRole("button", { name: "400%" }));
    const rerenderedBox = screen.getByTestId(`region-box-${savedAnn.annotationId}`);
    expect(parseFloat(rerenderedBox.style.left)).toBeCloseTo(12.5, 3);
    expect(parseFloat(rerenderedBox.style.top)).toBeCloseTo(10, 3);
    expect(parseFloat(rerenderedBox.style.width)).toBeCloseTo(25, 3);
    expect(parseFloat(rerenderedBox.style.height)).toBeCloseTo(30, 3);
  });

  it("③ Markdown 安全渲染（无 script 元素与 javascript: href、任务框可切、图片灯箱选框）与 XLSX 双 sheet/单元格批注", async () => {
    const { mock, calls } = setupFetchMock();
    vi.stubGlobal("fetch", mock);

    const mdText = [
      "# 场景色彩设定",
      "",
      "<script>window.__sfInjected = 1;</script>",
      "[危险链接](javascript:window.__sfInjected=2)",
      "![坏图](javascript:alert(9))",
      "![安全参考图](/superfish/api/v3/seed-media/palette_safe.png)",
      "",
      "- [ ] 核对主色温基准",
      "",
      "| 场景 | 主色 |",
      "| --- | --- |",
      "| 夜市 | 暖橙 |",
    ].join("\n");

    const mdView = render(h(SafeMarkdownReader, { markdownText: mdText }));

    // 无 <script> 元素、无 javascript: 链接或图片，脚本未执行
    expect(mdView.container.querySelector("script")).toBeNull();
    expect(mdView.container.innerHTML).not.toContain("<script>");
    expect((window as unknown as Record<string, unknown>).__sfInjected).toBeUndefined();
    expect(mdView.container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(mdView.container.querySelector('a[href^="data:"]')).toBeNull();
    expect(mdView.container.querySelector('img[src^="javascript:"]')).toBeNull();
    const dangerTextNode = screen.getByText("危险链接");
    expect(dangerTextNode.closest("a")).toBeNull();

    // 合法图片正常渲染
    const safeImg = screen.getByAltText("安全参考图") as HTMLImageElement;
    expect(safeImg.getAttribute("src")).toBe("/superfish/api/v3/seed-media/palette_safe.png");

    // 任务复选框可切换本地状态
    const checkbox = screen.getByRole("checkbox", { name: /核对主色温基准/ }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(screen.getByRole("table")).toBeTruthy();

    // 点击图片打开灯箱（SfDialog）并支持圈选批注
    fireEvent.click(safeImg);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByTestId("image-annotator")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    mdView.unmount();

    // XLSX 双 sheet 切换、冻结首行、列宽拖拽、单元格批注
    const sheets: SheetData[] = [
      { name: "分镜表", columns: ["镜头", "景别", "画面"], rows: [["01", "特写", "眼神"], ["02", "中景", "推门"]], freezeFirstRow: true },
      { name: "台词表", columns: ["角色", "台词"], rows: [["阿宁", "走吧"], ["师父", "等等"]], freezeFirstRow: true },
    ];
    const xlsxKr = makeKr({
      krId: "kr_xlsx_story",
      kind: "xlsx",
      title: "分镜台词对照表",
      annotationCount: 0,
      versions: [{ versionId: "ver_xlsx_v1", label: "V1", snapshotUrl: `${API}/seed-media/story.xlsx`, createdAt: "2026-12-24T20:00:00Z", changeNote: "首版" }],
      currentVersionId: "ver_xlsx_v1",
    });
    render(h(DeliveryReader, { detail: videoDetail({ kr: xlsxKr, annotations: [], sheets }), apiBase: API }));

    expect(screen.getByRole("tab", { name: "分镜表" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("xlsx-header-row").getAttribute("data-frozen")).toBe("true");
    expect(screen.getByTestId("xlsx-header-row").style.position).toBe("sticky");

    // 列宽拖拽手柄
    const beforeWidth = screen.getByTestId("col-width-0").style.width;
    fireEvent.mouseDown(screen.getByTestId("col-resize-0"), { clientX: 100 });
    fireEvent.mouseMove(window, { clientX: 165 });
    fireEvent.mouseUp(window);
    const afterWidth = screen.getByTestId("col-width-0").style.width;
    expect(afterWidth).not.toBe(beforeWidth);
    expect(parseFloat(afterWidth)).toBeGreaterThan(parseFloat(beforeWidth));

    // 点击单元格保存批注并在共享批注列表显示
    fireEvent.click(screen.getByTestId("sheet-cell-0-1"));
    fireEvent.change(screen.getByLabelText("单元格批注"), { target: { value: "这个镜头景别再拉近一档" } });
    fireEvent.click(screen.getByTestId("save-cell-annotation"));

    await waitFor(() => expect(screen.getByText("这个镜头景别再拉近一档")).toBeTruthy());
    expect(screen.getByText("分镜表 · B2")).toBeTruthy();
    const xlsxPost = calls.filter((c) => c.url.endsWith("/kr-annotations")).pop();
    expect(xlsxPost?.body).toMatchObject({ sheet: "分镜表", cell: "B2", body: "这个镜头景别再拉近一档" });

    // 切换台词表
    fireEvent.click(screen.getByRole("tab", { name: "台词表" }));
    expect(screen.getByRole("tab", { name: "台词表" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("xlsx-table").getAttribute("data-sheet")).toBe("台词表");
    expect(screen.queryByText("推门")).toBeNull(); // 已切走分镜表内容
    expect(screen.getByText("等等")).toBeTruthy();
    // 已保存的单元格批注仍在列表中保留
    expect(screen.getByText("这个镜头景别再拉近一档")).toBeTruthy();
  });

  it("④ V3→V4 对比显示作者声明统计，点 2 次确认与 1 次退回后仅确认项 verifiedByOwner 为真", async () => {
    const { mock, calls } = setupFetchMock();
    vi.stubGlobal("fetch", mock);

    const detail = videoDetail({
      compareSummary: {
        fromVersionLabel: "V3",
        toVersionLabel: "V4",
        declaredDoneCount: 3,
        declaredOpenCount: 1,
        items: [
          { annotationId: "cmp_1", body: "开场黑场太长，前 2 秒要见人物眼睛", authorClaim: "declared_done", verifiedByOwner: false },
          { annotationId: "cmp_2", body: "此处牌匾字有 AI 乱码，重绘", authorClaim: "declared_done", verifiedByOwner: false },
          { annotationId: "cmp_3", body: "袖口纹样改成云雷纹", authorClaim: "declared_done", verifiedByOwner: false },
          { annotationId: "cmp_bgm", body: "BGM 在第 30 秒盖过人声", authorClaim: "open", verifiedByOwner: false },
        ],
      },
    });

    render(h(DeliveryReader, { detail, apiBase: API }));
    fireEvent.click(screen.getByTestId("compare-v3-v4-btn"));

    const banner = screen.getByTestId("compare-summary-banner");
    expect(banner.textContent).toContain("作者声明已处理 3 条、未处理 1 条");
    expect(banner.textContent).toContain("BGM");
    expect(banner.textContent).toContain("上次 4 条意见");

    const panel = screen.getByTestId("compare-panel");
    expect(panel.querySelectorAll('[data-verified-by-owner="true"]').length).toBe(0);

    // 点 2 次「确认已改好」
    fireEvent.click(screen.getByTestId("confirm-annotation-cmp_1"));
    await waitFor(() => expect(screen.getByTestId("compare-verified-cmp_1").getAttribute("data-verified-by-owner")).toBe("true"));
    fireEvent.click(screen.getByTestId("confirm-annotation-cmp_2"));
    await waitFor(() => expect(screen.getByTestId("compare-verified-cmp_2").getAttribute("data-verified-by-owner")).toBe("true"));

    // 点 1 次「还没改好，退回」并附理由
    fireEvent.click(screen.getByTestId("reject-annotation-btn-cmp_bgm"));
    fireEvent.click(screen.getByRole("button", { name: "BGM 人声比例仍未调整" }));
    fireEvent.click(screen.getByTestId("confirm-reject-annotation-cmp_bgm"));
    await waitFor(() => expect(screen.getByTestId("compare-verified-cmp_bgm").textContent).toBe("退回修改"));

    // 只有点确认的两条 verifiedByOwner=true；退回与未点的条目均为 false
    expect(panel.querySelectorAll('[data-verified-by-owner="true"]').length).toBe(2);
    expect(screen.getByTestId("compare-verified-cmp_1").textContent).toBe("已确认已改好");
    expect(screen.getByTestId("compare-verified-cmp_2").textContent).toBe("已确认已改好");
    expect(screen.getByTestId("compare-verified-cmp_bgm").getAttribute("data-verified-by-owner")).toBe("false");
    expect(screen.getByTestId("compare-verified-cmp_3").getAttribute("data-verified-by-owner")).toBe("false");
    expect(screen.getByTestId("compare-verified-cmp_3").textContent).toBe("待确认");

    const verdictCalls = calls.filter((c) => c.url.endsWith("/kr-annotations/verdict"));
    expect(verdictCalls.map((c) => c.body?.verdict)).toEqual(["confirmed", "confirmed", "rejected"]);
    expect(String(verdictCalls[2]!.body?.note)).toContain("BGM");
  });

  it("④b 「模拟 V4 交付」调契约接口生成 V4 版本并直接展示对比清单", async () => {
    const { mock, calls } = setupFetchMock();
    vi.stubGlobal("fetch", mock);

    render(h(DeliveryReader, { detail: videoDetail(), apiBase: API }));
    fireEvent.click(screen.getByTestId("simulate-v4-btn"));

    await waitFor(() => expect(screen.getByTestId("compare-panel")).toBeTruthy());
    expect((screen.getByTestId("version-select") as HTMLSelectElement).value).toBe("ver_video_v4");
    expect(screen.getByTestId("compare-summary-banner").textContent).toContain("作者声明已处理 3 条、未处理 1 条");
    const simCalls = calls.filter((c) => c.url.endsWith("/kr-versions/simulate"));
    expect(simCalls).toHaveLength(1);
    expect(simCalls[0]!.body).toEqual({ krId: "kr_video_v3", versionLabel: "V4" });
  });

  it("⑤ compact 紧凑审片可用；无 sidebarRight 时「在浮窗打开」降级宽 Modal 且共享批注与进度不丢", async () => {
    const { mock } = setupFetchMock();
    vi.stubGlobal("fetch", mock);

    render(h(DeliveryReader, { detail: videoDetail(), density: "compact", sidebarRight: null, apiBase: API }));

    const root = screen.getByTestId("delivery-reader");
    expect(root.getAttribute("data-density")).toBe("compact");
    expect(screen.getByTestId("reader-video")).toBeTruthy();
    expect(screen.getByTestId("annotation-list")).toBeTruthy();
    // 紧凑版内也能通过/退回
    expect(within(screen.getByTestId("reader-decision-bar")).getByRole("button", { name: "通过验收" })).toBeTruthy();
    expect(within(screen.getByTestId("reader-decision-bar")).getByRole("button", { name: "退回" })).toBeTruthy();

    // 点击在浮窗打开 -> 无 sidebarRight 降级为内嵌宽 Modal
    fireEvent.click(screen.getByTestId("open-in-float"));
    const dialog = await screen.findByRole("dialog");
    const modalReader = within(dialog).getByTestId("delivery-reader");
    expect(modalReader.getAttribute("data-density")).toBe("full");

    // 外层先跳到 12.5 秒，验证共享 currentSec 同步到 Modal
    fireEvent.click(within(root).getByTestId("annotation-item-ann_v3_01").querySelector("button") as HTMLButtonElement);
    await waitFor(() => {
      const times = screen.getAllByTestId("video-current-time");
      expect(times.some((el) => el.textContent === "00:12.5")).toBe(true);
    });

    // 在 Modal 内新增一条 31.2 秒批注 -> 外层与 Modal 批注列表同步变 4（共享 annotations 状态）
    const modalInputs = within(dialog).getByLabelText("精确时间");
    fireEvent.change(modalInputs, { target: { value: "31.2" } });
    fireEvent.click(within(dialog).getByTestId("apply-video-time"));
    fireEvent.click(within(dialog).getByTestId("comment-at-time"));
    fireEvent.change(within(dialog).getByLabelText("批注意见内容"), { target: { value: "浮窗里补充的节奏批注" } });
    fireEvent.click(within(dialog).getByTestId("save-time-annotation"));

    await waitFor(() => {
      const counts = screen.getAllByTestId("annotation-count-number").map((el) => el.textContent);
      expect(counts).toEqual(["4", "4"]);
    });
    // 播放进度同样同步回外层
    const outerTimes = screen.getAllByTestId("video-current-time").map((el) => el.textContent);
    expect(outerTimes.every((t) => t === "00:31.2")).toBe(true);
  });

  it("⑤b 有宿主 sidebarRight 时点击「在浮窗打开」调用 openContent destination=float 且携带当前进度与批注", () => {
    const { mock } = setupFetchMock();
    vi.stubGlobal("fetch", mock);
    const openContent = vi.fn();

    render(h(DeliveryReader, {
      detail: videoDetail(),
      density: "compact",
      projectKey: "proj_yanwen_ep3",
      sidebarRight: { openContent },
      apiBase: API,
    }));

    fireEvent.click(screen.getByTestId("open-in-float"));
    expect(openContent).toHaveBeenCalledTimes(1);
    const [kind, content, opts] = openContent.mock.calls[0] as [string, Record<string, unknown>, Record<string, unknown>];
    expect(kind).toBe("superfish-delivery-reader");
    expect(opts.destination).toBe("float");
    expect(content.krId).toBe("kr_video_v3");
    expect(Array.isArray(content.annotations)).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
