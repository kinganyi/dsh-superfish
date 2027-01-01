/**
 * R-42 Phase 0 — loading tips host routes (`tests/v3-fb-r42-loading-routes.test.ts`, node env).
 *
 * Locks the storage/HTTP contract the settings editor depends on:
 *  - GET /loading-tips returns defaults unless a valid custom list is stored;
 *  - GET /loading-tips answers 503 LOADING_TIPS_READ_FAILED when reading the setting
 *    fails, never a fake 200 defaults list (the editor would otherwise treat the
 *    built-in defaults as the saved list and overwrite stored custom tips on save);
 *  - POST /loading-tips is owner-gated, validates before writing, stores
 *    { custom: true, tips, updatedAt } under setting key "loading_tips";
 *  - POST /loading-tips/reset stores { custom: false, tips: [], updatedAt } and returns defaults;
 *  - unrelated paths are not intercepted.
 */
import { describe, expect, it, vi } from "vitest";
import { tryHandleLoadingTipsRoutes } from "../src/host/routes/loading-tips-routes.ts";
import { BUILTIN_LOADING_TIPS } from "../src/shared/loading-tips.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

interface Response {
  status: number;
  ok: boolean;
  data: unknown;
  error: { code?: string; message?: string } | null;
}

interface HarnessOptions {
  method: string;
  subpath: string;
  body?: Record<string, unknown> | null;
  isOwner?: boolean;
  setting?: Record<string, unknown> | null;
  getSettingOk?: boolean;
  updateResult?: Record<string, unknown>;
  flush?: () => Promise<void>;
}

const ATTR_FOR_OWNER = {
  actorKind: "human",
  attribution: {
    actorKind: "human",
    actorId: "owner",
    onBehalfOf: "human:owner",
    recordedBy: "panel:http",
    delegationRef: "human_gate:owner_panel",
  },
} as const;

function makeHarness(options: HarnessOptions) {
  const responses: Response[] = [];
  const isOwner = options.isOwner !== false;
  const getSetting = vi.fn(() => ({
    ok: options.getSettingOk !== false,
    data: options.getSettingOk === false ? null : options.setting ?? null,
    effects: [],
  }));
  const effects = [{ kind: "refresh_panel", scope: "settings" }];
  const updateSettings = vi.fn(() =>
    options.updateResult ?? {
      ok: true,
      data: { key: "loading_tips", updatedAt: "2026-12-29T05:00:00.000Z" },
      effects,
    });
  const flush = vi.fn(options.flush ?? (async () => undefined));
  const engine = { getSetting, updateSettings };
  const outbox = { flush };
  const readBody = options.body === undefined ? {} : options.body;
  const readJsonBodyOrReply = vi.fn(async (_maxBytes?: number) =>
    readBody === null ? null : { body: readBody, rawText: JSON.stringify(readBody) });
  const respondDomain = vi.fn(async (result: { ok: boolean; data?: unknown; code?: string; message?: string }, okStatus = 200) => {
    if (result.ok) {
      responses.push({ status: okStatus, ok: true, data: result.data, error: null });
    } else {
      responses.push({
        status: 500,
        ok: false,
        data: null,
        error: { code: result.code ?? "DOMAIN_ERROR", message: result.message ?? "" },
      });
    }
  });
  const panelAttribution = vi.fn((_owner: boolean, actor: string) => ({
    actorKind: "human",
    attribution: { ...ATTR_FOR_OWNER.attribution, actorId: actor },
  }));
  const rctx = {
    req: {} as never,
    res: {} as never,
    peer: undefined,
    method: options.method,
    subpath: options.subpath,
    seg: options.subpath.split("/").filter(Boolean),
    sp: new URLSearchParams(),
    isOwner,
    deps: { prefix: "/superfish/api", engine, ctx: {}, outbox },
    engine,
    outbox,
    readJsonBodyOrReply,
    envelope: (ok: boolean, data: unknown, error: unknown) => ({
      ok,
      data,
      error,
      meta: { ts: "2026-12-29T05:00:00.000Z", durationMs: 0 },
    }),
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => {
      responses.push({ status, ok, data, error: error as Response["error"] });
    },
    denyOwnerRequired: () => {
      responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅机主可操作" } });
    },
    requireOwner: () => {
      if (!isOwner) {
        responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅机主可操作" } });
        return false;
      }
      return true;
    },
    respondDomain,
    actorFromBody: (body: Record<string, unknown>, owner: boolean) =>
      typeof body.actor === "string" && body.actor.length > 0 ? body.actor : owner ? "owner" : "viewer",
    panelAttribution,
  } as unknown as RouteContext;
  return {
    rctx,
    responses,
    getSetting,
    updateSettings,
    flush,
    readJsonBodyOrReply,
    respondDomain,
    panelAttribution,
    effects,
  };
}

async function dispatch(options: HarnessOptions) {
  const harness = makeHarness(options);
  const handled = await tryHandleLoadingTipsRoutes(harness.rctx);
  return { handled, ...harness };
}

describe("R-42 loading tips routes — GET /loading-tips", () => {
  it("无保存记录（getSetting 返回 data:null）时返回内置默认列表（副本）且 isCustom=false、updatedAt=null", async () => {
    const r = await dispatch({ method: "GET", subpath: "/loading-tips", setting: null });
    expect(r.handled).toBe(true);
    expect(r.getSetting).toHaveBeenCalledWith("loading_tips");
    expect(r.responses).toHaveLength(1);
    const res = r.responses[0]!;
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.error).toBeNull();
    const data = res.data as { tips: string[]; defaults: string[]; isCustom: boolean; updatedAt: string | null };
    expect(data.tips).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(data.defaults).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(data.isCustom).toBe(false);
    expect(data.updatedAt).toBeNull();
    // Returned arrays must be copies so callers cannot mutate the shared built-in list.
    expect(data.tips).not.toBe(BUILTIN_LOADING_TIPS);
    expect(data.defaults).not.toBe(BUILTIN_LOADING_TIPS);
    expect(r.updateSettings).not.toHaveBeenCalled();
    expect(r.flush).not.toHaveBeenCalled();
  });

  it("已保存合法自定义列表时返回清洗后的 tips、isCustom=true 与 updatedAt", async () => {
    const updatedAt = "2026-12-29T04:11:22.333Z";
    const r = await dispatch({
      method: "GET",
      subpath: "/loading-tips",
      setting: {
        custom: true,
        tips: ["  自定义 提示一  ", "自定义   提示一", "自定义 提示二"],
        updatedAt,
      },
    });
    expect(r.handled).toBe(true);
    const data = r.responses[0]!.data as { tips: string[]; defaults: string[]; isCustom: boolean; updatedAt: string | null };
    expect(data.tips).toEqual(["自定义 提示一", "自定义 提示二"]);
    expect(data.defaults).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(data.isCustom).toBe(true);
    expect(data.updatedAt).toBe(updatedAt);
  });

  it("存储的自定义列表为空/全空白/非字符串时回退默认列表并保持 isCustom=false", async () => {
    for (const tips of [[], ["", "   "], ["合法提示", 123], "不是数组"]) {
      const r = await dispatch({
        method: "GET",
        subpath: "/loading-tips",
        setting: { custom: true, tips, updatedAt: "2026-12-29T04:11:22.333Z" },
      });
      const data = r.responses[0]!.data as { tips: string[]; isCustom: boolean; updatedAt: string | null };
      expect(data.tips).toEqual([...BUILTIN_LOADING_TIPS]);
      expect(data.isCustom).toBe(false);
      expect(data.updatedAt).toBe("2026-12-29T04:11:22.333Z");
    }
  });

  it("历史自定义列表含 >20 字旧句时读宽保留（isCustom=true、原句不丢），供设置编辑器展示后精简", async () => {
    const legacyLong = "右侧栏还没选会话时，可以把当前会话一键绑定到项目再查看。";
    const updatedAt = "2026-12-29T04:11:22.333Z";
    const r = await dispatch({
      method: "GET",
      subpath: "/loading-tips",
      setting: { custom: true, tips: [legacyLong, "合法短句甲", "字".repeat(81)], updatedAt },
    });
    expect(r.handled).toBe(true);
    const data = r.responses[0]!.data as { tips: string[]; defaults: string[]; isCustom: boolean; updatedAt: string | null };
    expect(r.responses[0]!.status).toBe(200);
    expect(data.isCustom).toBe(true);
    expect(data.updatedAt).toBe(updatedAt);
    // Legacy 28-char sentence + short legal row survive; the corrupt 81-char row is dropped.
    expect(data.tips).toEqual([legacyLong, "合法短句甲"]);
    expect(data.defaults).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(r.updateSettings).not.toHaveBeenCalled();
  });

  it("读取设置失败返回 503 业务错误，不伪装成 200 默认列表", async () => {
    const r = await dispatch({ method: "GET", subpath: "/loading-tips", getSettingOk: false });
    expect(r.handled).toBe(true);
    expect(r.responses).toHaveLength(1);
    const res = r.responses[0]!;
    expect(res.status).toBe(503);
    expect(res.ok).toBe(false);
    // No tips payload at all: the editor must show an error + retry, never "saved defaults".
    expect(res.data).toBeNull();
    expect(res.error).toEqual({
      code: "LOADING_TIPS_READ_FAILED",
      message: "暂时无法读取加载提示文案，请稍后重试。",
    });
    expect(r.updateSettings).not.toHaveBeenCalled();
    expect(r.flush).not.toHaveBeenCalled();
    expect(r.respondDomain).not.toHaveBeenCalled();
  });

  it("GET 不要求 owner（与 /settings/overview 一致）", async () => {
    const r = await dispatch({ method: "GET", subpath: "/loading-tips", isOwner: false, setting: null });
    expect(r.handled).toBe(true);
    expect(r.responses).toHaveLength(1);
    expect(r.responses[0]!.status).toBe(200);
    expect(r.responses[0]!.ok).toBe(true);
  });
});

describe("R-42 loading tips routes — POST /loading-tips", () => {
  it("非 owner 被拒 403，不读 body、不写库、不 flush", async () => {
    const r = await dispatch({
      method: "POST",
      subpath: "/loading-tips",
      isOwner: false,
      body: { tips: ["合法提示文案"], actor: "owner" },
    });
    expect(r.handled).toBe(true);
    expect(r.responses).toHaveLength(1);
    expect(r.responses[0]).toMatchObject({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED" } });
    expect(r.readJsonBodyOrReply).not.toHaveBeenCalled();
    expect(r.updateSettings).not.toHaveBeenCalled();
    expect(r.flush).not.toHaveBeenCalled();
  });

  it("非法 tips 返回 400 业务码且不写库（空列表 / 过短 / 非数组）", async () => {
    const cases: Array<{ tips: unknown; code: string; message: string }> = [
      { tips: [], code: "EMPTY_TIPS", message: "至少保留一条加载提示文案。" },
      { tips: ["   ", "\n"], code: "EMPTY_TIPS", message: "至少保留一条加载提示文案。" },
      { tips: ["a"], code: "TIP_LENGTH", message: "每条提示文案需要 2–20 个字（不计空格）。" },
      { tips: ["字".repeat(21)], code: "TIP_LENGTH", message: "每条提示文案需要 2–20 个字（不计空格）。" },
      { tips: "不是数组", code: "INVALID_TIPS", message: "提示文案格式不正确。" },
    ];
    for (const item of cases) {
      const r = await dispatch({
        method: "POST",
        subpath: "/loading-tips",
        body: { tips: item.tips, actor: "owner" },
      });
      expect(r.handled).toBe(true);
      expect(r.responses).toHaveLength(1);
      expect(r.responses[0]).toMatchObject({
        status: 400,
        ok: false,
        data: null,
        error: { code: item.code, message: item.message },
      });
      expect(r.updateSettings).not.toHaveBeenCalled();
      expect(r.flush).not.toHaveBeenCalled();
    }
  });

  it("写严边界：20 可见字通过并写入，21 可见字 400 且不写库/不 flush", async () => {
    const twenty = "字".repeat(20);
    const rejected = await dispatch({
      method: "POST",
      subpath: "/loading-tips",
      body: { tips: [twenty + "字"], actor: "owner" },
    });
    expect(rejected.responses[0]).toMatchObject({
      status: 400,
      ok: false,
      data: null,
      error: { code: "TIP_LENGTH", message: "每条提示文案需要 2–20 个字（不计空格）。" },
    });
    expect(rejected.updateSettings).not.toHaveBeenCalled();
    expect(rejected.flush).not.toHaveBeenCalled();

    const accepted = await dispatch({
      method: "POST",
      subpath: "/loading-tips",
      body: { tips: [twenty], actor: "owner" },
    });
    expect(accepted.responses[0]).toMatchObject({
      status: 200,
      ok: true,
      data: { saved: true, tips: [twenty] },
    });
    expect(accepted.updateSettings).toHaveBeenCalledTimes(1);
    const stored = accepted.updateSettings.mock.calls[0]![1] as { custom: boolean; tips: string[] };
    expect(stored.custom).toBe(true);
    expect(stored.tips).toEqual([twenty]);
    expect(accepted.flush).toHaveBeenCalledTimes(1);
  });

  it("合法 tips 清洗后写入 loading_tips（custom=true）并返回 saved + 同一 updatedAt", async () => {
    const r = await dispatch({
      method: "POST",
      subpath: "/loading-tips",
      body: {
        tips: ["  新提示   一 ", "新提示 一", "", "新提示二"],
        actor: "owner",
      },
    });
    expect(r.handled).toBe(true);
    expect(r.updateSettings).toHaveBeenCalledTimes(1);
    const call = r.updateSettings.mock.calls[0] as unknown[];
    expect(call[0]).toBe("loading_tips");
    const stored = call[1] as { custom: boolean; tips: string[]; updatedAt: string };
    expect(stored.custom).toBe(true);
    expect(stored.tips).toEqual(["新提示 一", "新提示二"]);
    expect(typeof stored.updatedAt).toBe("string");
    expect(Number.isNaN(Date.parse(stored.updatedAt))).toBe(false);
    expect(call[2]).toBe("owner");
    expect(call[3]).toEqual({
      actorKind: "human",
      attribution: { ...ATTR_FOR_OWNER.attribution, actorId: "owner" },
    });
    expect(r.flush).toHaveBeenCalledTimes(1);
    expect(r.flush).toHaveBeenCalledWith(r.effects);
    expect(r.responses).toHaveLength(1);
    expect(r.responses[0]).toEqual({
      status: 200,
      ok: true,
      data: { saved: true, tips: ["新提示 一", "新提示二"], updatedAt: stored.updatedAt },
      error: null,
    });
  });

  it("updateSettings 失败时走 respondDomain，不 flush、不返回 saved", async () => {
    const r = await dispatch({
      method: "POST",
      subpath: "/loading-tips",
      body: { tips: ["仍然合法的提示"], actor: "owner" },
      updateResult: { ok: false, code: "SETTINGS_UPDATE_FAILED", message: "写入设置失败", effects: [] },
    });
    expect(r.handled).toBe(true);
    expect(r.updateSettings).toHaveBeenCalledTimes(1);
    expect(r.respondDomain).toHaveBeenCalledTimes(1);
    expect(r.flush).not.toHaveBeenCalled();
    expect(r.responses).toHaveLength(1);
    expect(r.responses[0]).toMatchObject({
      status: 500,
      ok: false,
      error: { code: "SETTINGS_UPDATE_FAILED", message: "写入设置失败" },
    });
  });

  it("body 不可解析（readJsonBodyOrReply 返回 null）时不写库", async () => {
    const r = await dispatch({ method: "POST", subpath: "/loading-tips", body: null });
    expect(r.handled).toBe(true);
    expect(r.readJsonBodyOrReply).toHaveBeenCalledTimes(1);
    expect(r.updateSettings).not.toHaveBeenCalled();
    expect(r.responses).toHaveLength(0);
  });
});

describe("R-42 loading tips routes — POST /loading-tips/reset", () => {
  it("reset 写入 { custom:false, tips: [] } 并返回默认列表副本", async () => {
    const r = await dispatch({
      method: "POST",
      subpath: "/loading-tips/reset",
      body: { actor: "owner" },
    });
    expect(r.handled).toBe(true);
    expect(r.updateSettings).toHaveBeenCalledTimes(1);
    const call = r.updateSettings.mock.calls[0] as unknown[];
    expect(call[0]).toBe("loading_tips");
    const stored = call[1] as { custom: boolean; tips: string[]; updatedAt: string };
    expect(stored.custom).toBe(false);
    expect(stored.tips).toEqual([]);
    expect(typeof stored.updatedAt).toBe("string");
    expect(call[2]).toBe("owner");
    expect(r.flush).toHaveBeenCalledTimes(1);
    expect(r.responses).toHaveLength(1);
    const res = r.responses[0]!;
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    const data = res.data as { saved: boolean; tips: string[]; updatedAt: string };
    expect(data.saved).toBe(true);
    expect(data.tips).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(data.tips).not.toBe(BUILTIN_LOADING_TIPS);
    expect(data.updatedAt).toBe(stored.updatedAt);
  });

  it("reset 接受空 body 对象（{}）", async () => {
    const r = await dispatch({ method: "POST", subpath: "/loading-tips/reset", body: {} });
    expect(r.handled).toBe(true);
    expect(r.updateSettings).toHaveBeenCalledTimes(1);
    expect(r.responses[0]!.status).toBe(200);
  });

  it("reset 非 owner 被拒 403 且不写库", async () => {
    const r = await dispatch({ method: "POST", subpath: "/loading-tips/reset", isOwner: false, body: { actor: "owner" } });
    expect(r.handled).toBe(true);
    expect(r.responses[0]).toMatchObject({ status: 403, ok: false, error: { code: "OWNER_REQUIRED" } });
    expect(r.updateSettings).not.toHaveBeenCalled();
    expect(r.flush).not.toHaveBeenCalled();
  });

  it("reset 的 updateSettings 失败时走 respondDomain 且不 flush", async () => {
    const r = await dispatch({
      method: "POST",
      subpath: "/loading-tips/reset",
      body: {},
      updateResult: { ok: false, code: "SETTINGS_UPDATE_FAILED", message: "写入设置失败", effects: [] },
    });
    expect(r.respondDomain).toHaveBeenCalledTimes(1);
    expect(r.flush).not.toHaveBeenCalled();
    expect(r.responses[0]).toMatchObject({ ok: false, error: { code: "SETTINGS_UPDATE_FAILED" } });
  });
});

describe("R-42 loading tips routes — dispatch boundaries", () => {
  it("无关路径/方法不接管、不响应", async () => {
    const cases: HarnessOptions[] = [
      { method: "GET", subpath: "/settings/overview" },
      { method: "POST", subpath: "/settings/prefs" },
      { method: "POST", subpath: "/loading-tips/extra" },
      { method: "GET", subpath: "/loading-tips/reset" },
    ];
    for (const options of cases) {
      const r = await dispatch(options);
      expect(r.handled).toBe(false);
      expect(r.responses).toHaveLength(0);
      expect(r.updateSettings).not.toHaveBeenCalled();
    }
  });
});
