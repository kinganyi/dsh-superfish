// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";
import { ensureSample2Schema } from "../src/storage/placement-store";
import { ForwardService } from "../src/app/forward-service";
import { ForwardDialog } from "../src/client/forward/ForwardDialog";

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
