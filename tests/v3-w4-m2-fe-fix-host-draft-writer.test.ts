/**
 * W4 M2 FE R2 — 「放入目标输入框草稿」走 DSH 官方 conversation.input.requestDraftInitialization。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHostDraftWriter,
  getActiveHostDraftWriter,
  setActiveHostDraftWriter,
} from "../src/client/forward/hostDraftWriter.ts";

afterEach(() => {
  setActiveHostDraftWriter(null);
});

function makeHostCtx() {
  const state = {
    requested: [] as Array<{ binding: unknown; prompt: string; when: unknown }>,
    opened: [] as string[],
    released: 0,
    result: "applied" as "applied" | "preserved" | "blocked",
  };
  const binding = { sessionId: "host-target" };
  const ctx = {
    get(name: string) {
      if (name === "sessions") {
        return {
          retain: (id: string, _options: unknown) => ({
            binding,
            ready: Promise.resolve(binding),
            release: () => { state.released += 1; },
          }),
          binding: (id: string) => (id === "host-target" ? binding : undefined),
        };
      }
      if (name === "conversation") {
        return {
          input: {
            requestDraftInitialization: (b: unknown, o: { prompt: string; whenDraftExists?: string }) => {
              state.requested.push({ binding: b, prompt: o.prompt, when: o.whenDraftExists });
              return state.result;
            },
          },
        };
      }
      if (name === "uiWorkspace") return { openSession: (id: string) => { state.opened.push(id); } };
      return undefined;
    },
  };
  return { ctx, state, binding };
}

describe("W4 M2 FE R2 — host composer draft writer", () => {
  it("retain → requestDraftInitialization(append) → openSession；成功才返回 ok:true", async () => {
    const { ctx, state, binding } = makeHostCtx();
    const writer = createHostDraftWriter(ctx);
    expect(writer).toBeTruthy();
    const out = await writer!("host-target", "转发正文");
    expect(out).toMatchObject({ ok: true, via: "host" });
    expect(state.requested).toHaveLength(1);
    expect(state.requested[0]!.binding).toBe(binding);
    expect(state.requested[0]!.prompt).toBe("转发正文");
    expect(state.requested[0]!.when).toBe("append");
    expect(state.opened).toEqual(["host-target"]);
    expect(state.released).toBeGreaterThan(0);
  });

  it("blocked/preserved 如实失败，不报成功；无宿主服务时给出可执行的替代提示", async () => {
    const a = makeHostCtx();
    a.state.result = "blocked";
    const outA = await createHostDraftWriter(a.ctx)! ("host-target", "x");
    expect(outA.ok).toBe(false);

    const b = makeHostCtx();
    b.state.result = "preserved";
    const outB = await createHostDraftWriter(b.ctx)! ("host-target", "x");
    expect(outB.ok).toBe(false);

    const none = createHostDraftWriter({});
    expect(none).toBeNull();
    const bare = await createHostDraftWriter({ get: () => undefined })!("host-target", "x");
    expect(bare.ok).toBe(false);
    // R-29 已移除「复制文本」按钮，不可写入草稿提示不再指向已删除的复制按钮。
    expect(!bare.ok && bare.message).toContain("暂不支持直接写入会话草稿");
    expect(!bare.ok && bare.message).not.toContain("复制文本");
  });

  it("setActiveHostDraftWriter 可被组件读取", () => {
    const w = vi.fn(() => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(w);
    expect(getActiveHostDraftWriter()).toBe(w);
  });
});
