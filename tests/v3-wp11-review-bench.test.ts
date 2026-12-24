// @vitest-environment jsdom
/**
 * 样板 1 成果台 `<ProjectResultsPage>` 交互验收测试（jsdom + @testing-library/react）。
 * 仅 mock `globalThis.fetch` 为内存态契约服务，组件内部发起真实 fetch 并按接口返回即时更新 UI。
 * 覆盖 Mandate 指定 5 组场景，并补充移除失败回滚、ZIP/PDF 预览与注册辅助安全性。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectResultsPage } from "../src/client/pages/projects-v3/ProjectResultsPage.tsx";
import { registerSample1DeliverablePanel } from "../src/client/delivery/register.ts";
import type {
  Annotation,
  AssetDirEntry,
  CompareSummary,
  DeliveryDetail,
  KrCard,
  KrStatus,
  KrVersion,
  ProjectOverview,
  SessionRef,
  SheetData,
  WorkStream,
} from "../src/client/delivery/types.ts";

const API = "/superfish/api/v3";
const PROJECT_KEY = "proj_yanwen_ep3";

function makeVersion(versionId: string, label: string, file: string, note: string): KrVersion {
  return {
    versionId,
    label,
    snapshotUrl: `${API}/seed-media/${file}`,
    posterUrl: `${API}/seed-media/poster_v3.png`,
    createdAt: "2026-12-24T20:00:00+08:00",
    changeNote: note,
  };
}

function makeAnnotation(partial: Partial<Annotation> & Pick<Annotation, "annotationId" | "krId" | "versionId" | "kind" | "body">): Annotation {
  return {
    author: "owner",
    mentions: [],
    createdAt: "2026-12-24T20:10:00+08:00",
    verifiedByOwner: false,
    ...partial,
  };
}

interface FakeBackend {
  readonly fetchMock: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
  control: {
    holdNextRemove: boolean;
    releaseRemove: (() => void) | null;
    failNextRemove: boolean;
  };
}

function createFakeBackend(): FakeBackend {
  const requests: FakeBackend["requests"] = [];
  const sessions: SessionRef[] = [
    { sessionUid: "sess_script_1", title: "第 3 集台词打磨", roleLabel: "编剧伙伴", deviceAgentLabel: "本机 · DSH 原生 Agent", lastActiveText: "2 分钟前", doingText: "改写第 18 场对手戏", streamId: "line_script" },
    { sessionUid: "sess_script_2", title: "分镜台词对照", roleLabel: "分镜伙伴", deviceAgentLabel: "远端工作站 · Codex", lastActiveText: "8 分钟前", doingText: "核对分镜表镜头号", streamId: "line_script" },
    { sessionUid: "sess_visual_1", title: "第 3 集初剪合成", roleLabel: "剪辑伙伴", deviceAgentLabel: "本机 · Claude Code", lastActiveText: "刚刚", doingText: "重绘 24 秒牌匾镜头", streamId: "line_visual" },
    { sessionUid: "sess_audio_1", title: "人声与配乐平衡", roleLabel: "混音伙伴", deviceAgentLabel: "远端工作站 · DSH headless", lastActiveText: "1 分钟前", doingText: "拉高第 30 秒人声增益", streamId: "line_audio" },
    { sessionUid: "sess_audio_2", title: "环境音效铺底", roleLabel: "音效伙伴", deviceAgentLabel: "本机 · WorkBuddy", lastActiveText: "20 分钟前", doingText: "整理雨声素材", streamId: "line_audio" },
  ];
  const streamMeta: Array<{ streamId: string; name: string; leadName: string; progressText: string }> = [
    { streamId: "line_script", name: "剧本与台词", leadName: "编剧组长 阿纸", progressText: "4/6" },
    { streamId: "line_visual", name: "画面与镜头", leadName: "分镜师 老白", progressText: "5/9" },
    { streamId: "line_audio", name: "声音与混音", leadName: "混音师 小满", progressText: "3/7" },
  ];

  const krs: KrCard[] = [
    {
      krId: "kr_video_v3",
      title: "第 3 集 V3 初剪 · 42 秒",
      kind: "video",
      status: "pending_acceptance",
      streamId: "line_visual",
      streamName: "画面与镜头",
      ownerAgentName: "剪辑阿剪",
      versions: [
        makeVersion("ver_video_v1", "V1", "ep3_v1.mp4", "首版粗剪"),
        makeVersion("ver_video_v2", "V2", "ep3_v2.mp4", "调整片头"),
        makeVersion("ver_video_v3", "V3", "ep3_v3.mp4", "完整 42 秒初剪"),
      ],
      currentVersionId: "ver_video_v3",
      summaryText: "42 秒东方奇幻短剧第 3 集初剪，含开场与牌匾镜头。",
      annotationCount: 3,
    },
    {
      krId: "kr_xlsx_story",
      title: "第 3 集分镜与台词对照表",
      kind: "xlsx",
      status: "pending_acceptance",
      streamId: "line_script",
      streamName: "剧本与台词",
      ownerAgentName: "编剧阿纸",
      versions: [makeVersion("ver_xlsx_v1", "V1", "story.xlsx", "分镜与台词首版对照")],
      currentVersionId: "ver_xlsx_v1",
      summaryText: "分镜表与台词表双工作表，支持按镜头号核对。",
      annotationCount: 0,
    },
    {
      krId: "kr_markdown_setting",
      title: "场景设定与色彩脚本",
      kind: "markdown",
      status: "delivered",
      streamId: "line_visual",
      streamName: "画面与镜头",
      ownerAgentName: "美术阿青",
      versions: [makeVersion("ver_md_v1", "V1", "setting.md", "场景色彩脚本初稿")],
      currentVersionId: "ver_md_v1",
      summaryText: "东方奇幻夜市场景设定、色彩基准与任务清单。",
      annotationCount: 0,
    },
    {
      krId: "kr_image_character",
      title: "角色立绘设定稿 V2",
      kind: "image",
      status: "pending_acceptance",
      streamId: "line_visual",
      streamName: "画面与镜头",
      ownerAgentName: "美术阿青",
      versions: [
        makeVersion("ver_image_v1", "V1", "char_v1.png", "立绘初稿"),
        makeVersion("ver_image_v2", "V2", "char_v2.png", "调整服饰配色"),
      ],
      currentVersionId: "ver_image_v2",
      summaryText: "女主立绘 V2，几何与渐变合成测试图。",
      annotationCount: 0,
    },
    {
      krId: "kr_zip_package",
      title: "第 2 集成片资料包",
      kind: "zip_pdf",
      status: "delivered",
      streamId: "line_script",
      streamName: "剧本与台词",
      ownerAgentName: "剪辑阿剪",
      versions: [makeVersion("ver_zip_v1", "V1", "episode2_package.zip", "第 2 集打包归档")],
      currentVersionId: "ver_zip_v1",
      summaryText: "包含分镜说明、成片参数与 PDF 说明文档。",
      annotationCount: 0,
    },
    {
      krId: "kr_episode1_accepted",
      title: "第 1 集已验收成片",
      kind: "video",
      status: "accepted",
      streamId: "line_visual",
      streamName: "画面与镜头",
      ownerAgentName: "剪辑阿剪",
      versions: [makeVersion("ver_episode1_v1", "V1", "ep1_v1.mp4", "首集成片")],
      currentVersionId: "ver_episode1_v1",
      summaryText: "第 1 集 45 秒成片，已通过验收。",
      annotationCount: 0,
      acceptedMeta: { actor: "owner", at: "2026-12-23 21:10", comment: "首集整体节奏到位，同意验收" },
    },
    {
      krId: "kr_test_draft",
      title: "测试草稿 KR",
      kind: "markdown",
      status: "delivered",
      streamId: "line_script",
      streamName: "剧本与台词",
      ownerAgentName: "编剧阿纸",
      versions: [makeVersion("ver_draft_v1", "V1", "draft.md", "临时草稿")],
      currentVersionId: "ver_draft_v1",
      summaryText: "用于验证移除与恢复的临时草稿。",
      annotationCount: 0,
    },
  ];

  const removedMap = new Map<string, { kr: KrCard; prevStatus: KrStatus }>();
  const annotations: Annotation[] = [
    makeAnnotation({ annotationId: "ann_v3_01", krId: "kr_video_v3", versionId: "ver_video_v3", kind: "time", startSec: 12.5, body: "开场黑场太长，前 2 秒要见人物眼睛" }),
    makeAnnotation({ annotationId: "ann_v3_02", krId: "kr_video_v3", versionId: "ver_video_v3", kind: "range", startSec: 24, endSec: 26.5, region: { x: 0.3, y: 0.2, w: 0.3, h: 0.2 }, body: "此处牌匾字有 AI 乱码，重绘" }),
    makeAnnotation({ annotationId: "ann_v3_03", krId: "kr_video_v3", versionId: "ver_video_v3", kind: "text", body: "BGM 在第 30 秒盖过人声" }),
  ];
  const compareByKr = new Map<string, CompareSummary>();
  let annSeq = 100;
  let versionSeq = 10;
  let hashSeq = 1;

  const sheetsForXlsx: SheetData[] = [
    { name: "分镜表", columns: ["镜头号", "景别", "画面内容"], rows: [["S01", "特写", "人物睁眼"], ["S02", "全景", "夜市牌匾"]], freezeFirstRow: true },
    { name: "台词表", columns: ["角色", "台词", "情绪"], rows: [["阿宁", "你终于来了", "低声"], ["师父", "别回头", "沉稳"]], freezeFirstRow: true },
  ];
  const assets: AssetDirEntry[] = [
    { entryId: "asset_md_1", fileName: "场景设定.md", relativeDir: "设定文档", workspaceLabel: "编剧工作区", sizeText: "3.2 KB", editedByUser: false, contentText: "# 场景设定\n初始色彩说明：冷青夜色。", krId: "kr_markdown_setting" },
    { entryId: "asset_txt_1", fileName: "台词备忘.txt", relativeDir: "台词草稿", workspaceLabel: "台词工作区", sizeText: "1.1 KB", editedByUser: false, contentText: "第 18 场：雨巷相遇。" },
  ];

  const streams = (): WorkStream[] =>
    streamMeta.map((m) => {
      const list = sessions.filter((s) => s.streamId === m.streamId);
      return { ...m, sessionCount: list.length, sessions: list.map((s) => ({ ...s })) };
    });

  const overview = (): ProjectOverview => {
    const active = krs.filter((k) => k.status !== "removed");
    const pending = active.filter((k) => k.status === "pending_acceptance");
    return {
      projectKey: PROJECT_KEY,
      title: "言纹 · 第 3 集交付",
      goalText: "做出一部让观众追下去的东方奇幻短剧",
      progressText: "4 / 11 项关键成果已验收（36%）",
      progressHint: "项目不以 100% 为必须终点",
      pendingCount: pending.length,
      streams: streams(),
      pendingItems: pending.map((k) => ({ ...k })),
      removedCount: removedMap.size,
      shelfItems: active.map((k) => ({ ...k })),
    };
  };

  const detailFor = (kr: KrCard, versionId?: string): DeliveryDetail => {
    const vid = versionId || kr.currentVersionId;
    const ver = kr.versions.find((v) => v.versionId === vid) ?? kr.versions[kr.versions.length - 1]!;
    const base: DeliveryDetail = {
      kr: { ...kr },
      activeVersion: { ...ver },
      annotations: annotations.filter((a) => a.krId === kr.krId && a.versionId === vid).map((a) => ({ ...a })),
      compareSummary: compareByKr.get(kr.krId) ?? null,
    };
    if (kr.kind === "xlsx") return { ...base, sheets: sheetsForXlsx.map((s) => ({ ...s })) };
    if (kr.kind === "markdown") {
      return {
        ...base,
        markdownText: "# 场景设定与色彩脚本\n\n- [ ] 核对主色调\n\n主色参考图：\n\n![主色](/superfish/api/v3/seed-media/palette.png)\n",
        imageUrls: [`${API}/seed-media/palette.png`],
      };
    }
    if (kr.kind === "zip_pdf") {
      return {
        ...base,
        pdfUrl: `${API}/seed-media/episode2_package.pdf`,
        zipTree: [
          { path: "说明文档", kind: "dir", sizeText: "-" },
          { path: "说明文档/分镜说明.txt", kind: "file", sizeText: "2 KB", previewText: "第 2 集开场共 12 个夜戏镜头。" },
          { path: "说明文档/制作手记.txt", kind: "file", sizeText: "1 KB", previewText: "海报与调色参数记录。" },
          { path: "说明文档/成片说明.pdf", kind: "file", sizeText: "120 KB", previewUrl: `${API}/seed-media/episode2_package.pdf` },
        ],
      };
    }
    return base;
  };

  const control: FakeBackend["control"] = { holdNextRemove: false, releaseRemove: null, failNextRemove: false };

  const reply = (data: unknown, status = 200): Response => {
    const body = status >= 200 && status < 300 && (data as { __rawError?: boolean }) === undefined
      ? { ok: true, data, error: null, meta: { ts: new Date().toISOString(), durationMs: 1 } }
      : data;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
      json: async () => body,
    } as unknown as Response;
  };

  const fetchMock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(urlStr, "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const path = u.pathname.startsWith(API) ? u.pathname.slice(API.length) : u.pathname;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    requests.push({ url: urlStr, method, body });

    if (method === "GET" && path === "/project-overview") return reply(overview());

    if (method === "POST" && path === "/sessions/assign-stream" && body) {
      const targetId = String(body.sessionUid);
      const targetStream = String(body.targetStreamId);
      const s = sessions.find((x) => x.sessionUid === targetId);
      if (!s) return reply({ ok: false, data: null, error: { code: "NOT_FOUND", message: "会话不存在" } }, 404);
      s.streamId = targetStream;
      return reply({ sessionUid: targetId, streamId: targetStream, titleUnchanged: true, roleUnchanged: true });
    }

    if (method === "GET" && path === "/kr-detail") {
      const kr = krs.find((k) => k.krId === u.searchParams.get("krId"));
      if (!kr) return reply({ ok: false, data: null, error: { code: "NOT_FOUND", message: "成果不存在" } }, 404);
      return reply(detailFor(kr, u.searchParams.get("versionId") ?? undefined));
    }

    if (method === "GET" && path === "/kr-annotations") {
      const krId = u.searchParams.get("krId") ?? "";
      const kr = krs.find((k) => k.krId === krId);
      const vid = u.searchParams.get("versionId") || kr?.currentVersionId;
      return reply({ items: annotations.filter((a) => a.krId === krId && a.versionId === vid) });
    }

    if (method === "POST" && path === "/kr-annotations" && body) {
      const ann: Annotation = {
        annotationId: `ann_new_${++annSeq}`,
        krId: String(body.krId),
        versionId: String(body.versionId),
        kind: (body.kind as Annotation["kind"]) ?? "text",
        ...(typeof body.startSec === "number" ? { startSec: body.startSec } : {}),
        ...(typeof body.endSec === "number" ? { endSec: body.endSec } : {}),
        ...(body.region ? { region: body.region as Annotation["region"] } : {}),
        ...(typeof body.sheet === "string" ? { sheet: body.sheet } : {}),
        ...(typeof body.cell === "string" ? { cell: body.cell } : {}),
        body: String(body.body ?? ""),
        mentions: Array.isArray(body.mentions) ? (body.mentions as string[]) : [],
        author: "owner",
        createdAt: new Date().toISOString(),
        verifiedByOwner: false,
      };
      annotations.push(ann);
      const kr = krs.find((k) => k.krId === ann.krId);
      const count = kr ? annotations.filter((a) => a.krId === kr.krId && a.versionId === kr.currentVersionId).length : 1;
      if (kr) kr.annotationCount = Math.max(kr.annotationCount, count);
      return reply({ annotation: ann, annotationCount: kr ? kr.annotationCount : count });
    }

    if (method === "POST" && path === "/kr-versions/simulate" && body) {
      const kr = krs.find((k) => k.krId === String(body.krId))!;
      const versionId = "ver_video_v4";
      let v = kr.versions.find((x) => x.versionId === versionId);
      if (!v) {
        v = makeVersion(versionId, "V4", "ep3_v4.mp4", "已修改开场黑场、牌匾与袖口，BGM 未改");
        kr.versions = [...kr.versions, v];
      }
      kr.currentVersionId = versionId;
      const sourceAnns = annotations.filter((a) => a.krId === kr.krId && a.versionId === "ver_video_v3");
      const items = sourceAnns.map((a) => ({
        annotationId: a.annotationId,
        body: a.body,
        authorClaim: a.body.includes("BGM") ? ("open" as const) : ("declared_done" as const),
        verifiedByOwner: a.verifiedByOwner,
      }));
      const doneCount = items.filter((i) => i.authorClaim === "declared_done").length;
      const openCount = items.filter((i) => i.authorClaim === "open").length;
      const compare: CompareSummary = {
        fromVersionLabel: "V3",
        toVersionLabel: "V4",
        items,
        declaredDoneCount: doneCount,
        declaredOpenCount: openCount,
      };
      compareByKr.set(kr.krId, compare);
      return reply({ version: v, compare });
    }

    if (method === "POST" && path === "/kr-annotations/verdict" && body) {
      const target = annotations.find((a) => a.annotationId === String(body.annotationId));
      if (!target) return reply({ ok: false, data: null, error: { code: "NOT_FOUND", message: "批注不存在" } }, 404);
      const verdict = body.verdict === "confirmed" ? "confirmed" : "rejected";
      const updated: Annotation = {
        ...target,
        verifiedByOwner: verdict === "confirmed",
        ownerVerdict: verdict,
        ...(typeof body.note === "string" ? { verdictNote: body.note } : {}),
      };
      const idx = annotations.indexOf(target);
      annotations[idx] = updated;
      return reply({ annotation: updated });
    }

    if (method === "POST" && path === "/kr-decision" && body) {
      const kr = krs.find((k) => k.krId === String(body.krId))!;
      if (body.decision === "accept") {
        kr.status = "accepted";
        kr.acceptedMeta = { actor: "owner", at: "2026-12-25 01:40", comment: "卡片直接验收通过" };
        return reply({ kr: { ...kr } });
      }
      if (body.decision === "reject") {
        kr.status = "rejected";
        kr.rejectReason = String(body.reason ?? "");
        return reply({
          kr: { ...kr },
          deliveryReceipt: { queued: true, deliveryState: "host_queued", message: "已通过统一投递队列通知负责伙伴" },
        });
      }
      const newVer = makeVersion(`ver_iter_${++versionSeq}`, `V${kr.versions.length + 1}`, `iter_${versionSeq}.mp4`, "发起迭代生成的新版本");
      kr.versions = [...kr.versions, newVer];
      kr.currentVersionId = newVer.versionId;
      kr.status = "delivered";
      return reply({ kr: { ...kr }, newVersion: newVer });
    }

    if (method === "GET" && path === "/asset-directory") return reply({ items: assets.map((a) => ({ ...a })) });

    if (method === "POST" && path === "/asset-edit" && body) {
      const entry = assets.find((a) => a.entryId === String(body.entryId))!;
      entry.contentText = String(body.content);
      entry.editedByUser = true;
      return reply({
        entry: { ...entry },
        newContentHash: `contentrev${++hashSeq}abcd`,
        editedByUser: true,
        sourceLabel: "由你手动编辑",
      });
    }

    if (method === "POST" && path === "/kr-save-to-library" && body) {
      return reply({
        saved: true,
        draftId: "draft_lib_001",
        message: `已存入「${String(body.folder)}」草稿箱，确认后正式入架`,
        openLibraryUrl: "/superfish/library?draft=draft_lib_001",
      });
    }

    if (method === "POST" && path === "/kr-remove" && body) {
      if (control.holdNextRemove) {
        control.holdNextRemove = false;
        await new Promise<void>((resolve) => {
          control.releaseRemove = resolve;
        });
      }
      if (control.failNextRemove) {
        control.failNextRemove = false;
        return reply({ ok: false, data: null, error: { code: "FORBIDDEN", message: "模拟网络中断拒绝移除" } }, 403);
      }
      const idx = krs.findIndex((k) => k.krId === String(body.krId));
      if (idx >= 0) {
        const [removed] = krs.splice(idx, 1);
        removedMap.set(removed!.krId, { kr: { ...removed!, status: "removed" }, prevStatus: removed!.status });
      }
      return reply({ removed: true, krId: String(body.krId) });
    }

    if (method === "GET" && path === "/kr-recently-removed") {
      return reply({ items: [...removedMap.values()].map((x) => ({ ...x.kr })) });
    }

    if (method === "POST" && path === "/kr-restore" && body) {
      const krId = String(body.krId);
      const hit = removedMap.get(krId);
      if (hit) {
        removedMap.delete(krId);
        const restored: KrCard = { ...hit.kr, status: hit.prevStatus };
        krs.push(restored);
        return reply({ restored: true, kr: { ...restored } });
      }
      return reply({ ok: false, data: null, error: { code: "NOT_FOUND", message: "未找到已移除项" } }, 404);
    }

    return reply({ ok: false, data: null, error: { code: "NOT_MOCKED", message: `未模拟路由 ${method} ${path}` } }, 404);
  };

  return { fetchMock, requests, control };
}

describe("样板 1 成果台 ProjectResultsPage（WP11 / 样板1前端）", () => {
  let pauseSpy: ReturnType<typeof vi.spyOn>;
  let scrollIntoViewMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
    scrollIntoViewMock = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoViewMock,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("① 三段区块 DOM 顺序与单头部、页头「需要你处理」平滑滚动高亮、无管理类页名", async () => {
    const backend = createFakeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    const { container } = render(h(ProjectResultsPage, { projectKey: PROJECT_KEY, apiBase: API }));

    await waitFor(() => expect(screen.getByTestId("pending-queue-count").textContent).toBe("3"));
    await waitFor(() => expect(screen.getByTestId("shelf-card-grid").children.length).toBe(7));

    // 唯一头部、唯一 h1
    expect(container.querySelectorAll("header").length).toBe(1);
    expect(container.querySelectorAll("h1").length).toBe(1);
    expect(container.querySelector("h1")?.textContent).toBe("言纹 · 第 3 集交付");
    expect(screen.getByTestId("project-results-page").getAttribute("data-theme-mode")).toBe("auto");

    // 严格 DOM 顺序：目标 -> 工作线与货架 -> 需要你处理
    const goal = screen.getByTestId("section-goal");
    const streams = screen.getByTestId("section-streams");
    const pending = screen.getByTestId("section-pending");
    expect(goal.compareDocumentPosition(streams) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(streams.compareDocumentPosition(pending) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(goal.textContent).toContain("4 / 11 项关键成果已验收（36%）");
    expect(goal.textContent).toContain("项目不以 100% 为必须终点");
    expect(within(pending).getAllByTestId(/^kr-card-/).length).toBe(3);

    expect(container.textContent).not.toContain("管理关键成果");
    expect(container.textContent).not.toContain("关键成果管理");
    expect(container.textContent).not.toContain("已关闭历史");

    // 点击页头「需要你处理 3」平滑滚动并高亮首项卡片
    fireEvent.click(screen.getByTestId("header-pending-btn"));
    expect(scrollIntoViewMock).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));
    const firstPendingCard = within(pending).getAllByTestId(/^kr-card-/)[0]!;
    expect(firstPendingCard.classList.contains("sf-kr-highlight")).toBe(true);
    expect(firstPendingCard.getAttribute("data-highlighted")).toBe("true");
  });

  it("② 会话行点标题出现「打开对话」，「归属」2 步切换工作线且标题角色不变", async () => {
    const backend = createFakeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    const onOpenSession = vi.fn();
    render(h(ProjectResultsPage, { projectKey: PROJECT_KEY, apiBase: API, onOpenSession }));

    await waitFor(() => expect(screen.getByTestId("session-row-sess_audio_1").getAttribute("data-stream-id")).toBe("line_audio"));

    const rowBefore = screen.getByTestId("session-row-sess_audio_1");
    expect(screen.getByTestId("session-title-sess_audio_1").textContent).toBe("人声与配乐平衡");
    expect(screen.getByTestId("session-role-sess_audio_1").textContent).toBe("混音伙伴");
    expect(rowBefore.textContent).toContain("拉高第 30 秒人声增益");

    // 点会话名右侧出现「打开对话」并触发跳转
    expect(screen.queryByTestId("open-session-sess_audio_1")).toBeNull();
    fireEvent.click(screen.getByTestId("session-title-sess_audio_1"));
    const openBtn = screen.getByTestId("open-session-sess_audio_1");
    fireEvent.click(openBtn);
    expect(onOpenSession).toHaveBeenCalledWith("sess_audio_1");

    // 归属 2 步：第 1 步点「归属」，第 2 步点目标工作线「剧本与台词」
    fireEvent.click(screen.getByTestId("assign-btn-sess_audio_1"));
    const targetBtn = screen.getByTestId("assign-target-sess_audio_1-line_script");
    expect(targetBtn.textContent).toBe("剧本与台词");
    fireEvent.click(targetBtn);

    await waitFor(() =>
      expect(screen.getByTestId("session-row-sess_audio_1").getAttribute("data-stream-id")).toBe("line_script"),
    );

    // 物理位置移动到目标工作线卡内
    const targetStreamCard = screen.getByTestId("stream-card-line_script");
    expect(within(targetStreamCard).queryByTestId("session-row-sess_audio_1")).not.toBeNull();
    expect(within(screen.getByTestId("stream-card-line_audio")).queryByTestId("session-row-sess_audio_1")).toBeNull();

    // 标题与角色完全不变
    expect(screen.getByTestId("session-title-sess_audio_1").textContent).toBe("人声与配乐平衡");
    expect(screen.getByTestId("session-role-sess_audio_1").textContent).toBe("混音伙伴");

    const assignCalls = backend.requests.filter((r) => r.url.endsWith("/sessions/assign-stream"));
    expect(assignCalls.length).toBe(1);
    expect(assignCalls[0]!.body).toEqual({ sessionUid: "sess_audio_1", targetStreamId: "line_script" });
  });

  it("③ 视频卡内嵌 <video controls> 可直接播；卡片通过验收/退回 chips 即时更新状态与回执", async () => {
    const backend = createFakeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    render(h(ProjectResultsPage, { projectKey: PROJECT_KEY, apiBase: API }));

    await waitFor(() => expect(screen.getByTestId("pending-queue-count").textContent).toBe("3"));

    // 内嵌 video controls 不跳页即可播放
    const pendingSection = screen.getByTestId("section-pending");
    const videoCardInPending = within(pendingSection).getByTestId("kr-card-kr_video_v3");
    const videoEl = within(videoCardInPending).getByTestId("card-video-kr_video_v3") as HTMLVideoElement;
    expect(videoEl.tagName).toBe("VIDEO");
    expect(videoEl.controls).toBe(true);
    expect(videoEl.getAttribute("src")).toContain("/seed-media/ep3_v3.mp4");

    // 点「通过验收」-> 状态变已验收、待处理提示消失、pending 数减 1
    fireEvent.click(within(videoCardInPending).getByRole("button", { name: "通过验收" }));
    await waitFor(() => expect(screen.getByTestId("pending-queue-count").textContent).toBe("2"));
    expect(screen.getByTestId("header-pending-btn").textContent).toContain("需要你处理 2");
    const shelfVideoCard = within(screen.getByTestId("section-streams")).getByTestId("kr-card-kr_video_v3");
    expect(shelfVideoCard.getAttribute("data-status")).toBe("accepted");
    expect(within(shelfVideoCard).getByTestId("kr-status-kr_video_v3").textContent).toBe("已验收");
    expect(within(shelfVideoCard).queryByTestId("pending-hint-kr_video_v3")).toBeNull();
    expect(within(pendingSection).queryByTestId("kr-card-kr_video_v3")).toBeNull();

    // 对台词表 KR 点退回 -> 点常用 chips 填入理由 -> 确认退回 -> 投递回执
    const xlsxCardInPending = within(pendingSection).getByTestId("kr-card-kr_xlsx_story");
    fireEvent.click(within(xlsxCardInPending).getByRole("button", { name: "退回" }));
    fireEvent.click(screen.getByTestId("reject-chip-画面节奏再紧凑些"));
    expect((screen.getByTestId("reject-reason-kr_xlsx_story") as HTMLInputElement).value).toBe("画面节奏再紧凑些");
    fireEvent.click(screen.getByTestId("confirm-reject-kr_xlsx_story"));

    await waitFor(() => expect(screen.getByTestId("pending-queue-count").textContent).toBe("1"));
    expect(screen.getByTestId("header-pending-btn").textContent).toContain("需要你处理 1");
    const shelfXlsxCard = within(screen.getByTestId("section-streams")).getByTestId("kr-card-kr_xlsx_story");
    expect(shelfXlsxCard.getAttribute("data-status")).toBe("rejected");
    expect(within(shelfXlsxCard).getByTestId("kr-status-kr_xlsx_story").textContent).toBe("退回修改");
    expect(within(shelfXlsxCard).getByTestId("delivery-receipt-kr_xlsx_story").textContent).toContain("已通过统一投递队列通知负责伙伴");
    expect(within(shelfXlsxCard).getByTestId("delivery-state-kr_xlsx_story").textContent).toContain("host_queued");

    const decisionBodies = backend.requests.filter((r) => r.url.endsWith("/kr-decision")).map((r) => r.body);
    expect(decisionBodies).toContainEqual({ krId: "kr_video_v3", decision: "accept" });
    expect(decisionBodies).toContainEqual({ krId: "kr_xlsx_story", decision: "reject", reason: "画面节奏再紧凑些" });
  });

  it("④ 移除测试草稿 KR 在慢接口期间立即乐观消失，最近移除抽屉一键恢复", async () => {
    const backend = createFakeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    render(h(ProjectResultsPage, { projectKey: PROJECT_KEY, apiBase: API }));

    await waitFor(() => expect(screen.getByTestId("kr-card-kr_test_draft")).toBeTruthy());
    expect(screen.getByTestId("removed-count-badge").textContent).toBe("0");

    // 挂起下一次 /kr-remove 响应，验证响应未返回期间卡片已从 UI 消失
    backend.control.holdNextRemove = true;
    fireEvent.click(screen.getByTestId("remove-kr-kr_test_draft"));
    fireEvent.click(screen.getByTestId("confirm-remove-kr_test_draft"));

    // 同步立即断言（此刻 POST 仍在 pending）
    expect(screen.queryByTestId("kr-card-kr_test_draft")).toBeNull();
    expect(screen.getByTestId("removed-count-badge").textContent).toBe("1");

    // 放行接口完成软删
    expect(backend.control.releaseRemove).not.toBeNull();
    backend.control.releaseRemove!();
    await waitFor(() => expect(backend.requests.some((r) => r.url.endsWith("/kr-remove"))).toBe(true));

    // 打开最近移除抽屉 -> 恢复
    fireEvent.click(screen.getByTestId("recently-removed-btn"));
    await waitFor(() => expect(screen.getByTestId("removed-item-kr_test_draft")).toBeTruthy());
    fireEvent.click(screen.getByTestId("restore-kr-kr_test_draft"));

    await waitFor(() => expect(screen.getByTestId("kr-card-kr_test_draft")).toBeTruthy());
    expect(screen.getByTestId("removed-count-badge").textContent).toBe("0");
    await waitFor(() => expect(screen.queryByTestId("removed-item-kr_test_draft")).toBeNull());
  });

  it("④b 移除接口失败时自动回滚恢复原卡片并显示失败提示条", async () => {
    const backend = createFakeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    render(h(ProjectResultsPage, { projectKey: PROJECT_KEY, apiBase: API }));

    await waitFor(() => expect(screen.getByTestId("kr-card-kr_test_draft")).toBeTruthy());
    backend.control.failNextRemove = true;

    fireEvent.click(screen.getByTestId("remove-kr-kr_test_draft"));
    fireEvent.click(screen.getByTestId("confirm-remove-kr_test_draft"));
    expect(screen.queryByTestId("kr-card-kr_test_draft")).toBeNull();

    await waitFor(() => expect(screen.getByTestId("remove-error-banner").textContent).toContain("已恢复原卡片"));
    expect(screen.getByTestId("kr-card-kr_test_draft")).toBeTruthy();
    expect(screen.getByTestId("removed-count-badge").textContent).toBe("0");
  });

  it("⑤ 成果区「编辑原文」按钮不灰置、可编辑保存显示「由你手动编辑」，收进书房弹窗确认流程", async () => {
    const backend = createFakeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    render(h(ProjectResultsPage, { projectKey: PROJECT_KEY, apiBase: API }));

    await waitFor(() => expect(screen.getByTestId("kr-card-kr_markdown_setting")).toBeTruthy());

    // 切到成果区视图
    fireEvent.click(screen.getByRole("tab", { name: "成果区" }));
    await waitFor(() => expect(screen.getByTestId("asset-row-asset_md_1")).toBeTruthy());

    const editBtn = screen.getByTestId("edit-asset-btn-asset_md_1") as HTMLButtonElement;
    expect(editBtn.disabled).toBe(false);
    expect(editBtn.textContent).toBe("编辑原文");
    expect(screen.getByTestId("asset-row-asset_md_1").textContent).toContain("编剧工作区");

    fireEvent.click(editBtn);
    const textarea = screen.getByTestId("asset-textarea-asset_md_1") as HTMLTextAreaElement;
    expect(textarea.value).toContain("初始色彩说明");
    const newText = "# 场景设定\n修订：改为金青撞色，强调人物轮廓光。";
    fireEvent.change(textarea, { target: { value: newText } });
    expect(textarea.value).toBe(newText);

    fireEvent.click(screen.getByTestId("save-asset-btn-asset_md_1"));
    await waitFor(() => expect(screen.getByTestId("edited-badge-asset_md_1").textContent).toBe("由你手动编辑"));
    expect(screen.getByTestId("asset-version-hash-asset_md_1").textContent).toContain("contentrev2");
    expect(screen.getByTestId("asset-row-asset_md_1").textContent).toContain("金青撞色");

    const editCalls = backend.requests.filter((r) => r.url.endsWith("/asset-edit"));
    expect(editCalls.length).toBe(1);
    expect(editCalls[0]!.body).toEqual({ entryId: "asset_md_1", content: newText });

    // 按 KR 归集切换视图
    fireEvent.click(screen.getByTestId("group-by-kr-btn"));
    expect(screen.getByTestId("asset-kr-groups").textContent).toContain("kr_markdown_setting");

    // 回到货架对 Markdown KR 收进书房
    fireEvent.click(screen.getByRole("tab", { name: "成果货架" }));
    const mdCard = screen.getByTestId("kr-card-kr_markdown_setting");
    fireEvent.click(within(mdCard).getByTestId("save-library-btn-kr_markdown_setting"));

    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("书房目标目录") as HTMLInputElement).value).toBe("设定资料");
    fireEvent.click(within(dialog).getByTestId("confirm-save-library"));

    await waitFor(() => expect(within(dialog).getByTestId("save-library-success").textContent).toContain("书房草稿"));
    const link = within(dialog).getByTestId("open-library-link") as HTMLAnchorElement;
    expect(link.textContent).toBe("去书房查看");
    expect(link.getAttribute("href")).toContain("/superfish/library");

    const libCalls = backend.requests.filter((r) => r.url.endsWith("/kr-save-to-library"));
    expect(libCalls.length).toBe(1);
    expect(libCalls[0]!.body).toMatchObject({ krId: "kr_markdown_setting", folder: "设定资料" });
    expect(Array.isArray(libCalls[0]!.body?.tags)).toBe(true);
  });

  it("⑥ ZIP 内部文本即时预览与 PDF iframe 兜底、已验收卡发起迭代生成新版本", async () => {
    const backend = createFakeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    render(h(ProjectResultsPage, { projectKey: PROJECT_KEY, apiBase: API }));

    await waitFor(() => expect(screen.getByTestId("kr-card-kr_zip_package")).toBeTruthy());

    // ZIP + PDF 审片
    fireEvent.click(screen.getByTestId("open-reader-kr_zip_package"));
    await waitFor(() => expect(screen.getByTestId("zip-preview-text").textContent).toContain("第 2 集开场共 12 个夜戏镜头"));
    fireEvent.click(screen.getByTestId("zip-file-说明文档/制作手记.txt"));
    await waitFor(() => expect(screen.getByTestId("zip-preview-text").textContent).toContain("海报与调色参数记录"));
    // 目录收起/展开
    const dirBtn = screen.getByTestId("zip-dir-说明文档");
    fireEvent.click(dirBtn);
    expect(dirBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(dirBtn);
    expect(dirBtn.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "PDF 文档" }));
    const iframe = screen.getByTitle("PDF 预览") as HTMLIFrameElement;
    expect(iframe.tagName).toBe("IFRAME");
    expect(iframe.getAttribute("src")).toContain("episode2_package.pdf");
    const externalLink = screen.getByRole("link", { name: /在新窗口/ }) as HTMLAnchorElement;
    expect(externalLink.getAttribute("target")).toBe("_blank");
    expect(externalLink.getAttribute("rel")).toContain("noopener");

    // 关闭弹窗，测试已完成卡发起迭代
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const accCard = screen.getByTestId("kr-card-kr_episode1_accepted");
    expect(accCard.textContent).toContain("首集整体节奏到位");
    fireEvent.click(within(accCard).getByTestId("iterate-kr-kr_episode1_accepted"));
    await waitFor(() => expect(screen.getByTestId("kr-card-kr_episode1_accepted").textContent).toContain("版本 V2"));
    expect(screen.getByTestId("kr-card-kr_episode1_accepted").textContent).toContain("已发起迭代，生成新版本 V2 交付");
  });

  it("⑦ registerSample1DeliverablePanel 对空 inject 返回与抛错均安全降级且 disposer 幂等", () => {
    const registered: Record<string, unknown>[] = [];
    const ctx = {
      get(name: string) {
        if (name === "sidebarRightTabs") {
          return { register: () => undefined }; // 宿主返回 undefined 场景
        }
        return undefined;
      },
      slots: {
        inject(_slot: string, factory: () => unknown) {
          // 模拟宿主延迟同步执行回调，且返回 undefined
          const res = factory();
          expect(typeof res).toBe("function");
          return undefined;
        },
        register(opts: Record<string, unknown>) {
          registered.push(opts);
          return undefined;
        },
      },
    };

    const dispose = registerSample1DeliverablePanel(ctx, { projectKey: PROJECT_KEY });
    expect(registered.length).toBe(2);
    expect(() => {
      dispose();
      dispose();
    }).not.toThrow();

    // 异常 ctx 也不外抛
    const badDispose = registerSample1DeliverablePanel({
      slots: {
        inject() {
          throw new Error("host boom");
        },
        register() {
          return undefined;
        },
      },
    });
    expect(() => badDispose()).not.toThrow();
  });
});
