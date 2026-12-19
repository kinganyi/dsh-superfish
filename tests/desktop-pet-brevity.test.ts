import { describe, expect, it } from "vitest";
import { HomeService } from "../src/app/home-service.ts";
import type { CompanionQuestion, CompanionReply } from "../src/domain/companion.ts";
import { DesktopChatError, parseDesktopChatRequest } from "../src/host/desktop-presence.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";

interface CapturedPrompt {
  readonly provider: string;
  readonly model: string;
  readonly system: string | undefined;
  readonly prompt: Record<string, any>;
}

const signal = new AbortController().signal;

function createHarness(answer: string | ((prompt: Record<string, any>) => string) = "好的。") {
  const db = openSqlite(":memory:");
  const store = new CompanionStore(db);
  store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const captured: CapturedPrompt[] = [];
  const llm = {
    async *stream(args: any) {
      const prompt = JSON.parse(args.messages[0].content[0].text) as Record<string, any>;
      captured.push({ provider: args.provider, model: args.model, system: args.system, prompt });
      const text = typeof answer === "function" ? answer(prompt) : answer;
      yield { type: "text-delta", delta: JSON.stringify({ text }) };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  const home = new HomeService(store, {
    engine: {} as never, llm: llm as never, agents: null, agentDefaultModel: null,
  });
  return { db, store, home, captured };
}

const asks = (requestId: string, text: string, extra: Partial<CompanionQuestion> = {}): CompanionQuestion =>
  ({ requestId, text, ...extra });

describe("桌宠专用简洁回答通道", () => {
  it("desktop-pet 标记和短答规则进入模型 prompt；带引用证据时规则仍在，历史不带规则", async () => {
    const { store, home, captured } = createHarness("潮汐航标在东岸 [1]。");
    store.saveRecord({ kind: "memory", text: "潮汐航标在东岸，之前确认过。" });
    const first = await home.ask(asks("pet-1", "之前记的潮汐航标是什么", { delivery: "desktop-pet" }), signal);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.prompt.delivery).toBe("desktop-pet");
    expect(captured[0]!.prompt.evidence.length).toBeGreaterThan(0);
    expect(JSON.stringify(captured[0]!.prompt.evidence)).toContain("潮汐航标");
    expect(captured[0]!.system).toContain("桌宠专用通道（delivery=desktop-pet）");
    expect(captured[0]!.system).toContain("先用 2–4 个短句或最多 3 条要点直接回答");
    expect(captured[0]!.system).toContain("只保留关键数字、异常、待主人决定的事项与必要的来源引用");
    expect(captured[0]!.system).toContain("不要输出大表格、完整名单或重复背景");
    expect(captured[0]!.system).toContain("SuperFish 主页查看完整内容");
    expect(captured[0]!.system).toContain("不得删去必要的安全、错误、待确认或待审批警告");
    expect(captured[0]!.system).toContain("不得省略、改动或编造来源引用");
    // 简洁要求只在通道级 system 指令里，不是用户消息，也不进入存储或下一轮历史。
    expect(captured[0]!.prompt.history).toEqual([]);
    expect(captured[0]!.prompt.question).toBe("之前记的潮汐航标是什么");
    expect(JSON.stringify(captured[0]!.prompt)).not.toContain("桌宠专用通道");
    const messages = store.messages(first.thread.id);
    expect(messages.map(m => m.text)).toEqual(["之前记的潮汐航标是什么", "潮汐航标在东岸 [1]。"]);
    expect(messages[0]!.text).not.toContain("2–4 个短句");

    const second = await home.ask(asks("pet-2", "再说一遍", {
      delivery: "desktop-pet", threadId: first.thread.id, previousId: first.assistant.id,
    }), signal);
    expect(second.thread.id).toBe(first.thread.id);
    expect(captured).toHaveLength(2);
    expect(captured[1]!.prompt.history.map((m: any) => m.text)).toEqual(["之前记的潮汐航标是什么", "潮汐航标在东岸 [1]。"]);
    expect(JSON.stringify(captured[1]!.prompt.history)).not.toContain("桌宠专用通道");
    expect(JSON.stringify(captured[1]!.prompt.history)).not.toContain("2–4 个短句");
  });

  it("普通主页/默认请求不附带桌面标记或短答指令（回归）", async () => {
    const { store, home, captured } = createHarness("主页完整回答。");
    store.saveRecord({ kind: "memory", text: "潮汐航标在东岸，之前确认过。" });
    await home.ask(asks("home-1", "之前记的潮汐航标是什么"), signal);
    await home.ask(asks("home-2", "之前记的潮汐航标是什么", { delivery: undefined }), signal);
    expect(captured).toHaveLength(2);
    for (const call of captured) {
      expect("delivery" in call.prompt).toBe(false);
      expect(call.system).not.toContain("桌宠专用通道");
      expect(call.system).not.toContain("2–4 个短句");
      expect(call.system).not.toContain("SuperFish 主页查看完整内容");
      expect(call.prompt.evidence.length).toBeGreaterThan(0);
    }
  });

  it("/v1/chat 严格白名单解析并固定注入 desktop-pet，忽略调用方通道与提示词字段", () => {
    const parsed = parseDesktopChatRequest({
      requestId: "chat-1", text: "  你好  ", threadId: "ct_1", previousId: "cm_1", includeLocalHistory: true,
      delivery: "home", system: "EVIL_SYSTEM", prompt: "EVIL_PROMPT", model: "attacker/model",
    });
    expect(parsed).toEqual({
      requestId: "chat-1", text: "你好", delivery: "desktop-pet",
      threadId: "ct_1", previousId: "cm_1", includeLocalHistory: true,
    });
    expect("system" in parsed).toBe(false);
    expect("prompt" in parsed).toBe(false);
    expect("model" in parsed).toBe(false);
    expect(() => parseDesktopChatRequest({ requestId: "chat-2", text: "   " })).toThrow(DesktopChatError);
    expect(() => parseDesktopChatRequest({ requestId: "bad id", text: "你好" })).toThrow(DesktopChatError);
    expect(() => parseDesktopChatRequest({ requestId: "chat-3", text: "你好", includeLocalHistory: "yes" })).toThrow(DesktopChatError);
  });

  it("模型仍返回长文本时原样存储、原样返回，同 requestId 重放一致且不再次调用模型", async () => {
    const longReply = "长答复开头。" + "模型仍选择完整展开的背景、名单和细节。".repeat(300);
    const { store, home, captured } = createHarness(longReply);
    const question = asks("pet-long", "请详细说明全部内容", { delivery: "desktop-pet" });
    const first = await home.ask(question, signal);
    expect(captured).toHaveLength(1);
    expect(first.assistant.text).toBe(longReply);
    expect(first.assistant.text.length).toBeGreaterThan(5000);
    const stored = store.messages(first.thread.id);
    expect(stored).toHaveLength(2);
    expect(stored[1]!.text).toBe(longReply);
    expect(stored[0]!.text).toBe("请详细说明全部内容");
    expect(store.threads()).toHaveLength(1);

    const replay = await home.ask(question, signal);
    expect(replay).toEqual(first);
    expect(captured).toHaveLength(1);
    expect(store.messages(first.thread.id)).toHaveLength(2);

    // 同一 requestId 更换通道或内容属于冲突，不能把桌宠短版/长版与主页回复混用。
    await expect(home.ask(asks("pet-long", "请详细说明全部内容"), signal)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(home.ask(asks("pet-long", "换了内容", { delivery: "desktop-pet" }), signal)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(home.ask(asks("pet-bad", "你好", { delivery: "other" as never }), signal)).rejects.toMatchObject({ code: "INVALID" });
    expect(captured).toHaveLength(1);
  });

  it("同一桌宠线程续写复用线程；本地确定性兜底长内容不受简洁通道影响", async () => {
    const { store, home, captured } = createHarness("桌宠短答。");
    store.saveRecord({ kind: "memory", text: "一条较长的记录：" + "细节".repeat(200) });
    store.configure({ modelRef: "local", allowContext: false, quiet: false });
    const first = await home.ask(asks("pet-thread-1", "我的共同记忆"), signal);
    expect(first.assistant.localOnly).toBe(true);
    expect(first.assistant.model).toBeNull();
    expect(first.assistant.text).toContain("细节".repeat(200));
    expect(captured).toHaveLength(0);

    const petLocal = await home.ask(asks("pet-local", "我的共同记忆", { delivery: "desktop-pet" }), signal);
    expect(petLocal.assistant.localOnly).toBe(true);
    expect(petLocal.assistant.model).toBeNull();
    expect(petLocal.assistant.text).toBe(first.assistant.text);
    const homeLocal = await home.ask(asks("home-local", "我的共同记忆"), signal);
    expect(homeLocal.assistant.text).toBe(first.assistant.text);
    expect(captured).toHaveLength(0);
    expect(store.messages(petLocal.thread.id)[1]!.text).toBe(first.assistant.text);

    store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
    const modelFirst = await home.ask(asks("pet-thread-2", "开始一个线程", { delivery: "desktop-pet" }), signal);
    const modelNext = await home.ask(asks("pet-thread-3", "接着聊", {
      delivery: "desktop-pet", threadId: modelFirst.thread.id, previousId: modelFirst.assistant.id,
    }), signal);
    expect(modelNext.thread.id).toBe(modelFirst.thread.id);
    expect(store.threads().filter(t => t.id === modelFirst.thread.id)).toHaveLength(1);
    expect(store.messages(modelFirst.thread.id).map(m => m.text)).toEqual(["开始一个线程", "桌宠短答。", "接着聊", "桌宠短答。"]);
    expect(captured).toHaveLength(2);
    expect(captured[1]!.prompt.delivery).toBe("desktop-pet");
  });
});
