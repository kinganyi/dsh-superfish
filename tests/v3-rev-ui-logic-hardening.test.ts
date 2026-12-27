// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HabitProposalCard } from "../src/client/agent/home/HabitProposalCard";
import { artifactFailure } from "../src/host/routes/artifact-routes";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";
import { ensureSample2Schema } from "../src/storage/placement-store";
import { ForwardService } from "../src/app/forward-service";
import { ForwardDialog } from "../src/client/forward/ForwardDialog";
import { DecisionControls } from "../src/client/delivery/DecisionControls";
import { DeliveryReader } from "../src/client/delivery/DeliveryReader";
import { createDeliveryApi } from "../src/client/delivery/api";
import type { DeliveryDetail, KrCard } from "../src/client/delivery/types";

const databases: SqlDatabase[] = [];
function memoryDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  databases.push(db);
  return db;
}
function reply(data: unknown) {
  const envelope = { ok: true, data };
  return { ok: true, status: 200, json: async () => envelope, text: async () => JSON.stringify(envelope) };
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const change = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

describe("B1 · 转发操作与网络重试", () => {
  it("切页只预览；响应丢失重试复用同一 requestId；另一个会话走真实宿主草稿", async () => {
    const db = memoryDb();
    ensureSample2Schema(db);
    const service = new ForwardService({ db });
    const sent: string[] = [];
    let deliverCount = 0;
    const seenRequests = new Set<string>();
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push(body.requestId);
      if (url.endsWith("/w24-forward/deliver")) {
        deliverCount += 1;
        const duplicate = seenRequests.has(body.requestId);
        seenRequests.add(body.requestId);
        if (deliverCount === 1) throw new Error("首次伙伴投递成功后断线");
        return reply({
          status: "delivered", message: "已交由宿主投递", requestId: body.requestId,
          targetSessionUid: body.targetSessionUid ?? "", attemptedAt: "t", deduplicated: duplicate,
        });
      }
      if (!url.endsWith("/forward") || init.method !== "POST") throw new Error("非转发请求");
      const result = service.submit(body);
      if (!result.ok) throw new Error(result.code);
      return reply(result.data);
    });
    vi.stubGlobal("fetch", fetch);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const hostDraftWriter = vi.fn(() => ({ ok: true as const, via: "host" as const, message: "已放入目标输入框草稿，由你确认后再发" }));
    const props = {
      open: true, onClose: () => {}, selectedText: "分镜一", sourceLabel: "编剧", hostDraftWriter,
      peers: [{ botId: "a", sessionUid: "sa", name: "甲", hostSessionId: "ha" }, { botId: "b", sessionUid: "sb", name: "乙", hostSessionId: "hb" }],
    };
    const view = render(h(ForwardDialog, props));
    click("forward-tab-cross");
    expect(screen.getByTestId("cross-tool-card").textContent).toContain("分镜一");
    expect(fetch).not.toHaveBeenCalled();
    click("forward-copy-button");
    click("forward-copy-button");
    await screen.findByText("已复制到剪贴板");
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(service.listRecords().map((r) => r.mode)).toEqual(["copy_card"]);
    click("forward-tab-peer");
    click("forward-peer-send");
    await screen.findByTestId("forward-error");
    click("forward-peer-send");
    expect((await screen.findByTestId("forward-receipt")).textContent).toContain("未重复发送");
    expect(sent[1]).toBe(sent[2]);
    change("forward-peer-select", "b");
    expect(screen.queryByTestId("forward-receipt")).toBeNull();
    click("forward-peer-send");
    await screen.findByTestId("forward-receipt");
    change("forward-note-input", "修改意见");
    click("forward-peer-send");
    await screen.findByTestId("forward-receipt");
    view.rerender(h(ForwardDialog, { ...props, selectedText: "分镜二" }));
    click("forward-peer-send");
    await screen.findByTestId("forward-receipt");
    click("forward-tab-session");
    click("forward-session-send");
    await screen.findByTestId("forward-draft-preview");
    expect(hostDraftWriter).toHaveBeenCalledTimes(1);
    click("forward-immediate-checkbox");
    click("forward-session-send");
    await waitFor(() => expect(deliverCount).toBeGreaterThanOrEqual(5));
    expect(new Set(sent).size).toBeGreaterThanOrEqual(5);
  });

  it("同键异参报冲突，省略键时也区分草稿和立即发送", () => {
    const db = memoryDb();
    ensureSample2Schema(db);
    const promptSession = vi.fn();
    const service = new ForwardService({ db, promptSession });
    const input = { kind: "to_session", targetSessionUid: "sa", text: "意见", sourceLabel: "编剧" };
    const original = { ...input, requestId: "same" };
    expect(service.submit(original)).toMatchObject({ ok: true, data: { deduplicated: false } });
    for (const delta of [{ kind: "cross_tool" }, { targetSessionUid: "sb" }, { immediateSend: true }, { text: "新意见" }, { note: "补充" }, { sourceLabel: "导演" }]) {
      expect(service.submit({ ...original, ...delta })).toMatchObject({ ok: false, code: "FORWARD_REQUEST_CONFLICT" });
    }
    expect(service.submit(original)).toMatchObject({ ok: true, data: { deduplicated: true } });
    expect(service.listRecords()).toHaveLength(1);
    expect(service.submit(input)).toMatchObject({ ok: true, data: { mode: "placed_in_draft" } });
    expect(service.submit({ ...input, immediateSend: true })).toMatchObject({ ok: true, data: { mode: "sent_to_session" } });
    expect(promptSession).toHaveBeenCalledTimes(1);
  });
});
const version = { versionId: "v3", label: "V3", snapshotUrl: "", createdAt: "", changeNote: "" };
const kr: KrCard = {
  krId: "review", title: "分镜", kind: "markdown", status: "pending_acceptance", streamId: "story",
  streamName: "剧本", ownerAgentName: "编剧", versions: [version], currentVersionId: "v3", summaryText: "正文", annotationCount: 1,
};
const detail: DeliveryDetail = {
  kr, activeVersion: version, annotations: [{
    annotationId: "a", krId: kr.krId, versionId: "v3", kind: "text", author: "作者",
    body: "开头缩短", mentions: [], createdAt: "", verifiedByOwner: true,
  }],
};

describe("B2 · 声明、核对与投递分开显示", () => {
  it("无其他版本、补取失败时均不推算；重试只显示真实声明，人工核对单独保留", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error("断线")).mockResolvedValueOnce(reply({
      ...detail, compareSummary: {
        fromVersionLabel: "V3", toVersionLabel: "V4", declaredDoneCount: 0, declaredOpenCount: 1,
        items: [{ annotationId: "a", body: "开头缩短", authorClaim: "open", verifiedByOwner: true }],
      },
    }));
    vi.stubGlobal("fetch", fetch);
    render(h(DeliveryReader, { detail }));
    click("compare-v3-v4-btn");
    expect(screen.getByText("暂无作者声明对比摘要")).toBeTruthy();
    expect(screen.getByTestId("annotation-verified-a").textContent).toContain("已确认");
    expect(screen.queryByTestId("compare-summary-banner")).toBeNull();
    fireEvent.click(screen.getByText("重新获取"));
    await screen.findByText("暂无作者声明对比摘要");
    expect(screen.queryByTestId("compare-summary-banner")).toBeNull();
    fireEvent.click(screen.getByText("重新获取"));
    expect((await screen.findByTestId("compare-summary-banner")).textContent).toContain("作者声明已处理 0 条、未处理 1 条");
    expect(screen.getByTestId("compare-verified-a").textContent).toContain("已确认");
    expect(fetch).toHaveBeenCalledTimes(2);
    click("reject-annotation-btn-a");
    expect((screen.getByTestId("confirm-reject-annotation-a") as HTMLButtonElement).disabled).toBe(true);
  });

  it("空白理由不能退回；缺回执只回读一次，不把退回当作通知", async () => {
    const rejected = { ...kr, status: "rejected" };
    const fetch = vi.fn().mockResolvedValueOnce(reply({ kr: rejected }))
      .mockResolvedValueOnce(reply({ ...detail, kr: { ...rejected, title: "回读结果" } }));
    vi.stubGlobal("fetch", fetch);
    const onKrChanged = vi.fn();
    render(h(DecisionControls, { kr, onKrChanged }));
    click("open-reject-review");
    change("reject-reason-review", "   ");
    expect((screen.getByTestId("confirm-reject-review") as HTMLButtonElement).disabled).toBe(true);
    click("confirm-reject-review");
    expect(fetch).not.toHaveBeenCalled();
    change("reject-reason-review", "  补齐镜头  ");
    click("confirm-reject-review");
    await screen.findByText("结果已提交，投递状态待核实");
    await waitFor(() => expect(onKrChanged).toHaveBeenCalledTimes(1));
    expect(onKrChanged.mock.calls[0][0]).toMatchObject({ title: "回读结果", status: "rejected" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetch.mock.calls[0][1].body).reason).toBe("补齐镜头");
    expect(fetch.mock.calls[1][0]).toContain("/kr-detail?krId=review");
    expect(fetch.mock.calls[1][1].method).toBe("GET");
    expect(screen.queryByTestId("delivery-receipt-review")).toBeNull();
    expect(document.body.textContent).not.toMatch(/已通知|通知负责伙伴|已进入统一投递队列/);
  });

  it("空结果、错对象、未变更、未知或相反状态均不能报告验收成功", async () => {
    const api = createDeliveryApi();
    for (const data of [null, {}, { kr }, { kr: { status: "other" } }, { kr: { status: "rejected" } },
      { kr: { krId: "other", status: "accepted" } }, { krId: "other", kr: { status: "accepted" } }]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(data)));
      await expect(api.postDecision({ krId: kr.krId, decision: "accept" })).rejects.toMatchObject({ code: "DECISION_RESULT_INVALID" });
    }
    const onKrChanged = vi.fn();
    render(h(DecisionControls, { kr, onKrChanged }));
    click("accept-kr-review");
    await screen.findByRole("alert");
    expect(onKrChanged).not.toHaveBeenCalled();
    expect(screen.queryByText("已通过验收")).toBeNull();
  });
});
describe("B3 · 习惯提案按编号隔离", () => {
  const a = { proposalId: "A", status: "proposed", habitText: "甲的正文", evidenceQuote: "原话甲" };
  const b = { proposalId: "B", status: "proposed", habitText: "乙的正文", evidenceQuote: "原话乙" };

  it("同位置先后换卡时，草稿和已采纳状态均不串台", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply({ status: "active", habitText: "已改甲" })));
    const card = (proposal: typeof a) => h(HabitProposalCard, { proposal });
    const view = render(card(a));
    click("habit-edit-adopt");
    change("habit-edit-input", "甲的草稿");
    view.rerender(card({ ...a }));
    expect((screen.getByTestId("habit-edit-input") as HTMLInputElement).value).toBe("甲的草稿");
    view.rerender(card(b));
    expect(screen.queryByTestId("habit-edit-input")).toBeNull();
    click("habit-edit-adopt");
    expect((screen.getByTestId("habit-edit-input") as HTMLInputElement).value).toBe(b.habitText);
    view.rerender(card(a));
    click("habit-adopt");
    await screen.findByTestId("habit-decided-note");
    view.rerender(card(b));
    expect(screen.getByTestId("habit-proposal-text").textContent).toContain(b.habitText);
    expect(screen.getByTestId("habit-proposal-badge").textContent).toBe("proposed");
    expect(screen.getByTestId("habit-adopt")).toBeTruthy();
    expect(screen.queryByTestId("habit-decided-note")).toBeNull();
  });

  it("上一张的采纳响应晚到，不触发回调也不覆盖新卡", async () => {
    let resolve!: (value: ReturnType<typeof reply>) => void;
    vi.stubGlobal("fetch", () => new Promise<ReturnType<typeof reply>>((done) => { resolve = done; }));
    const onDecided = vi.fn();
    const view = render(h(HabitProposalCard, { proposal: a, onDecided }));
    click("habit-adopt");
    view.rerender(h(HabitProposalCard, { proposal: b, onDecided }));
    await act(async () => { resolve(reply({ ...a, status: "active" })); });
    expect(onDecided).not.toHaveBeenCalled();
    expect(screen.getByTestId("habit-proposal-text").textContent).toContain(b.habitText);
    expect((screen.getByTestId("habit-adopt") as HTMLButtonElement).disabled).toBe(false);
  });
});
describe("B4 · 版本号查重与接口错误净化", () => {
  it("唯一约束与主键冲突映射为 409，不透出底层 SQL 原文", () => {
    const started = Date.now();
    for (const code of [1555, 2067]) {
      const r = artifactFailure({ errcode: code, message: "UNIQUE constraint failed: sf_art_v3_versions.version_id" }, true, started);
      expect(r.status).toBe(409);
      expect(JSON.stringify(r.body)).not.toContain("UNIQUE constraint");
      expect(JSON.stringify(r.body)).not.toContain("sf_art_v3");
    }
    const r2 = artifactFailure({ code: "SQLITE_CONSTRAINT_UNIQUE", message: "UNIQUE constraint failed: x" }, false, started);
    expect(r2.status).toBe(409);
    expect(JSON.stringify(r2.body)).not.toContain("UNIQUE constraint");
  });

  it("普通未知异常（含路径与英文错误细节）返回固定中文文案，不回显 err.message", () => {
    const r = artifactFailure(new Error("SQLITE_ERROR near C:\\secret\\data.db syntax error token=sk-abcdef123456"), false, 1234);
    expect(r.status).toBe(500);
    const s = JSON.stringify(r.body);
    expect(s).not.toContain("secret");
    expect(s).not.toContain("sk-abcdef");
    expect(s).not.toContain("SQLITE_ERROR");
    expect(s).toContain("操作未成功");
  });

  it("另一 KR 占用预测 version_id 主键时，本 KR 新版本自动加后缀避让成功（旧逻辑必撞库）", async () => {
    const { openSqlite } = await import("../src/storage/sqlite-engine");
    const { ensureArtifactSampleSchema } = await import("../src/storage/artifact-store");
    const { seedSample1Preview } = await import("../src/app/artifacts/seed-sample1");
    const { createArtifactRouter } = await import("../src/host/routes/artifact-routes");
    const db = openSqlite(":memory:");
    try {
      ensureArtifactSampleSchema(db);
      seedSample1Preview(db);
      const router = createArtifactRouter({ db, mediaDir: process.cwd() });
      const krs = db.prepare("SELECT kr_id, current_version_id FROM sf_art_v3_krs ORDER BY sort_order ASC").all() as Array<{ kr_id: string; current_version_id: string }>;
      expect(krs.length).toBeGreaterThanOrEqual(2);
      const k1 = krs[0].kr_id;
      const k2 = krs[1].kr_id;

      // Predict base versionId for k1's next version labeled "V99": fromVersionId e.g. kr_video_v3 -> base kr_video_v99
      const fromId = krs[0].current_version_id;
      const m = /^(.*)v\d+(?:-\d+)?$/.exec(fromId);
      const predictedBase = m ? `${m[1]}v99` : `${fromId}_v99`;

      // Pre-occupy predictedBase under ANOTHER KR (k2), copying a real row's columns to satisfy NOT NULL constraints
      const templateRow = db.prepare("SELECT * FROM sf_art_v3_versions WHERE kr_id = ? LIMIT 1").get(k2) as Record<string, unknown>;
      const cols = Object.keys(templateRow);
      const vals = cols.map((c) => {
        if (c === "version_id") return predictedBase;
        if (c === "kr_id") return k2;
        if (c === "label") return "V99";
        return templateRow[c];
      });
      db.prepare(`INSERT INTO sf_art_v3_versions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...vals);

      const r = router({ method: "POST", path: "/superfish/api/v3/kr-versions/simulate", body: { krId: k1, versionLabel: "V99" }, isOwner: true });
      expect(r.kind).toBe("json");
      if (r.kind !== "json") throw new Error("expected json");
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.body)).not.toContain("UNIQUE constraint");
      const newVerId = (r.body.data as { version: { versionId: string } }).version.versionId;
      expect(newVerId).not.toBe(predictedBase);
      expect(newVerId.startsWith(predictedBase + "-")).toBe(true);

      // Repeated identical label calls on k1 also stay collision-free
      // Repeat call with same label on k1 follows simulateVersion's own idempotent reuse branch (no duplicate row, 200)
      const beforeCnt = (db.prepare("SELECT COUNT(*) AS c FROM sf_art_v3_versions WHERE kr_id = ?").get(k1) as { c: number }).c;
      const r2 = router({ method: "POST", path: "/superfish/api/v3/kr-versions/simulate", body: { krId: k1, versionLabel: "V99" }, isOwner: true });
      expect(r2.kind).toBe("json");
      if (r2.kind !== "json") throw new Error("expected json");
      expect(r2.status).toBe(200);
      const afterCnt = (db.prepare("SELECT COUNT(*) AS c FROM sf_art_v3_versions WHERE kr_id = ?").get(k1) as { c: number }).c;
      expect(afterCnt).toBe(beforeCnt);
    } finally {
      db.close();
    }
  });
});
