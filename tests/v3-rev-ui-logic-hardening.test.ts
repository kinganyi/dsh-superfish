// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HabitProposalCard } from "../src/client/agent/home/HabitProposalCard";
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
  it("切页只预览，复制后可发给不同目标；响应丢失重试不会重复投递", async () => {
    const db = memoryDb();
    ensureSample2Schema(db);
    const deliverPeer = vi.fn();
    const promptSession = vi.fn();
    const service = new ForwardService({ db, deliverPeer, promptSession });
    const sent: string[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (!url.endsWith("/forward") || init.method !== "POST") throw new Error("非转发请求");
      const body = JSON.parse(String(init.body));
      sent.push(body.requestId);
      const result = service.submit(body);
      if (!result.ok) throw new Error(result.code);
      if (sent.length === 2) throw new Error("首次伙伴投递成功后断线");
      return reply(result.data);
    });
    vi.stubGlobal("fetch", fetch);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const props = {
      open: true, onClose: () => {}, selectedText: "分镜一", sourceLabel: "编剧",
      peers: [{ botId: "a", sessionUid: "sa", name: "甲" }, { botId: "b", sessionUid: "sb", name: "乙" }],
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
    expect(deliverPeer).toHaveBeenCalledTimes(1);
    click("forward-peer-send");
    expect((await screen.findByTestId("forward-receipt")).textContent).toContain("未重复发送");
    expect(sent[1]).toBe(sent[2]);
    expect(deliverPeer).toHaveBeenCalledTimes(1);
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
    expect(deliverPeer.mock.calls.map(([input]) => input.botId)).toEqual(["a", "b", "b", "b"]);
    click("forward-tab-session");
    click("forward-session-send");
    await screen.findByTestId("forward-draft-preview");
    expect(promptSession).not.toHaveBeenCalled();
    click("forward-immediate-checkbox");
    click("forward-session-send");
    await screen.findByTestId("forward-immediate-link");
    expect(promptSession).toHaveBeenCalledTimes(1);
    expect(new Set(sent).size).toBe(7);
    expect(service.listRecords()).toHaveLength(7);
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
