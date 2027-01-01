// @vitest-environment jsdom
/**
 * Agent Link settings location-verification tests.
 *
 * Everything here is synthetic: the real AgentLinkSettings component is driven against mocked
 * fetch responses only, with no real files, accounts, applications or desktop processes involved.
 * The tests prove that a success notice is shown only when the probe response proves the submitted
 * candidate was verified and saved (entry present, non-null complete scope for the selected app on
 * the local device, and the submitted location echoed back), and that failures and stale/late
 * responses never clear the typed inputs or overwrite newer catalog state.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { AgentLinkSettings } from "../src/client/agent-link/AgentLinkSettings.tsx";
import type { LinkApp, LinkCatalog, LinkEntry } from "../src/client/agent-link/api.ts";

const originalFetch = globalThis.fetch;

interface RecordedCall {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown> | null;
}

type FetchHandler = (call: RecordedCall) => Response | Promise<Response> | undefined;

let calls: RecordedCall[] = [];
let handler: FetchHandler = () => undefined;

const LOCAL_DEVICE = { deviceId: "local", label: "本机", online: true };
const OLD_EXE = "D:\\synthetic\\old\\WorkBuddy.exe";
const OLD_DATA = "D:\\synthetic\\old\\data";
const CANDIDATE_EXE = "D:\\synthetic\\candidate\\WorkBuddy.exe";
const CANDIDATE_DATA = "D:\\synthetic\\candidate\\data";
const AGY_EXE = "D:\\synthetic\\apps\\agy.exe";
const AGY_DESKTOP_EXE = "D:\\synthetic\\apps\\Antigravity.exe";
const AGY_ELSEWHERE = "D:\\synthetic\\other\\agy.exe";
const OLD_DETAIL = "合成旧位置条目";
const SUCCESS_DETAIL = "合成位置校验通过";
const PROBE_PATH = "/superfish/api/agent-links/probe";
const CATALOG_PATH = "/superfish/api/agent-links/catalog";

beforeEach(() => {
  calls = [];
  handler = () => undefined;
  clearSuperfishCache();
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  clearSuperfishCache();
});

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-28T00:00:00.000Z", durationMs: 1 } });
}
function apiFail(message: string, code = "TEST_FAIL", status = 400): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-28T00:00:00.000Z", durationMs: 1 } }, status);
}
function deferredResponse(): { readonly promise: Promise<Response>; readonly resolve: (response: Response) => void } {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((res) => { resolve = res; });
  return { promise, resolve };
}

function installFetch(next: FetchHandler): void {
  handler = next;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const url = new URL(raw, "http://localhost");
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try {
        const parsed: unknown = JSON.parse(init.body);
        body = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
      } catch {
        body = null;
      }
    }
    const call: RecordedCall = { method: (init?.method ?? "GET").toUpperCase(), path: url.pathname, body };
    calls.push(call);
    const response = await handler(call);
    return response ?? apiFail(`unhandled ${call.method} ${url.pathname}`, "NOT_FOUND", 404);
  }) as unknown as typeof fetch;
}

function postCalls(): RecordedCall[] {
  return calls.filter((call) => call.method === "POST");
}
function probePosts(): RecordedCall[] {
  return postCalls().filter((call) => call.path === PROBE_PATH);
}
function getCount(): number {
  return calls.filter((call) => call.method === "GET").length;
}

function entryFor(app: LinkApp, overrides: Partial<LinkEntry> = {}): LinkEntry {
  return {
    app,
    installed: true,
    executable: null,
    dataDir: null,
    detail: "合成探测条目",
    capabilities: {
      tiers: { sidebar: "available", background: "unsupported", task: "unknown", connector: "unknown" },
      create: true,
      resume: true,
      context: true,
      observe: true,
      models: ["synthetic-model"],
    },
    scope: { app, deviceId: "local", profileId: `prof-${app}`, workspace: `D:\\synthetic\\workspace\\${app}` },
    recommended: "sidebar",
    ...overrides,
  };
}

function catalogOf(entries: readonly LinkEntry[]): LinkCatalog {
  return { devices: [LOCAL_DEVICE], entries, directReady: false, commandReady: false };
}

function oldCatalog(): LinkCatalog {
  return catalogOf([
    entryFor("dsh", { executable: "D:\\synthetic\\old\\DeepSeek Harness.exe", detail: "合成旧 DSH 条目" }),
    entryFor("workbuddy", { executable: OLD_EXE, dataDir: OLD_DATA, detail: OLD_DETAIL }),
  ]);
}

function verifiedCatalog(overrides: Partial<LinkEntry> = {}): LinkCatalog {
  return catalogOf([
    entryFor("workbuddy", {
      executable: CANDIDATE_EXE,
      dataDir: CANDIDATE_DATA,
      detail: SUCCESS_DETAIL,
      ...overrides,
    }),
  ]);
}

function unverifiedEntry(overrides: Partial<LinkEntry> = {}): LinkEntry {
  return entryFor("workbuddy", {
    installed: null,
    executable: CANDIDATE_EXE,
    dataDir: null,
    detail: "合成未核实条目",
    capabilities: {
      tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
      create: false,
      resume: false,
      context: false,
      observe: false,
    },
    scope: null,
    recommended: null,
    ...overrides,
  });
}

/**
 * Standard handler: initial GET returns the old catalog (with the old WorkBuddy location), the
 * explicit POST /probe answers from `probe`, and any later catalog reads answer from `reload`.
 */
function installSettingsFetch(options: {
  readonly probe?: (call: RecordedCall) => Response | Promise<Response>;
  readonly reload?: () => Response | Promise<Response>;
}): void {
  let catalogReads = 0;
  installFetch((call) => {
    if (call.method === "GET" && call.path === CATALOG_PATH) {
      catalogReads += 1;
      if (catalogReads === 1) return apiOk(oldCatalog());
      return options.reload ? options.reload() : apiOk(oldCatalog());
    }
    if (call.method === "POST" && call.path === PROBE_PATH) {
      return options.probe ? options.probe(call) : apiFail("unexpected probe", "UNEXPECTED", 500);
    }
    return undefined;
  });
}

const exeInput = (): HTMLInputElement => screen.getByLabelText("程序位置（本机）") as HTMLInputElement;
const dirInput = (): HTMLInputElement => screen.getByLabelText("数据目录（本机）") as HTMLInputElement;
const saveButton = (): HTMLButtonElement => screen.getByRole("button", { name: "校验并保存位置" }) as HTMLButtonElement;

async function renderSettings(): Promise<ReturnType<typeof render>> {
  const view = render(<AgentLinkSettings isActive />);
  await waitFor(() => expect(screen.getByLabelText("本机发现说明")).toBeTruthy());
  return view;
}

async function fillCandidateAndSave(app: LinkApp, executable: string, dataDir: string): Promise<void> {
  fireEvent.change(screen.getByLabelText("本机应用"), { target: { value: app } });
  fireEvent.change(exeInput(), { target: { value: executable } });
  fireEvent.change(dirInput(), { target: { value: dataDir } });
  fireEvent.click(saveButton());
  await waitFor(() => expect(probePosts().length).toBeGreaterThan(0));
}

function expectNoSavedClaim(): void {
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByText(/位置已通过校验并保存/)).toBeNull();
}

function expectWorkBuddyCardContains(text: string): void {
  expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).toContain(text);
}

describe("AgentLinkSettings 位置校正 · 成功仅在候选被真实证明后出现", () => {
  it("进入只 GET；提交的两项与返回条目、scope、位置回显一致时才提示成功，清空两项且只 POST /probe", async () => {
    installSettingsFetch({
      probe: () => apiOk(verifiedCatalog()),
    });
    await renderSettings();
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(postCalls()).toHaveLength(0);
    expectWorkBuddyCardContains(OLD_DETAIL);

    fireEvent.change(screen.getByLabelText("本机应用"), { target: { value: "workbuddy" } });
    fireEvent.change(exeInput(), { target: { value: `  ${CANDIDATE_EXE}  ` } });
    fireEvent.change(dirInput(), { target: { value: ` ${CANDIDATE_DATA} ` } });
    expect(saveButton().disabled).toBe(false);
    // A double click must not duplicate the explicit request.
    const save = saveButton();
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(probePosts()).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("本机位置已通过校验并保存"));

    expect(probePosts()).toHaveLength(1);
    expect(probePosts()[0]!.body).toEqual({
      deviceId: "local",
      app: "workbuddy",
      executable: CANDIDATE_EXE,
      dataDir: CANDIDATE_DATA,
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(exeInput().value).toBe("");
    expect(dirInput().value).toBe("");
    expectWorkBuddyCardContains(SUCCESS_DETAIL);
    // No implicit binding write: the only POST is the explicit probe.
    expect(postCalls().every((call) => call.path === PROBE_PATH)).toBe(true);
    expect(calls.some((call) => call.path.endsWith("/agent-links/bind"))).toBe(false);
  });

  it("只提交程序位置时成功仅清程序位置，空白数据目录保持原样", async () => {
    installSettingsFetch({
      probe: () => apiOk(verifiedCatalog({ dataDir: null })),
    });
    await renderSettings();

    fireEvent.change(screen.getByLabelText("本机应用"), { target: { value: "workbuddy" } });
    fireEvent.change(exeInput(), { target: { value: CANDIDATE_EXE } });
    fireEvent.change(dirInput(), { target: { value: "   " } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(probePosts()).toHaveLength(1));
    expect(probePosts()[0]!.body).toEqual({
      deviceId: "local",
      app: "workbuddy",
      executable: CANDIDATE_EXE,
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("本机位置已通过校验并保存"));

    expect(exeInput().value).toBe("");
    expect(dirInput().value).toBe("   ");
  });

  it("只提交数据目录时成功仅清数据目录，空白程序位置保持原样", async () => {
    installSettingsFetch({
      probe: () => apiOk(verifiedCatalog({ executable: null, dataDir: CANDIDATE_DATA })),
    });
    await renderSettings();

    fireEvent.change(screen.getByLabelText("本机应用"), { target: { value: "workbuddy" } });
    fireEvent.change(exeInput(), { target: { value: "  " } });
    fireEvent.change(dirInput(), { target: { value: CANDIDATE_DATA } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(probePosts()).toHaveLength(1));
    expect(probePosts()[0]!.body).toEqual({
      deviceId: "local",
      app: "workbuddy",
      dataDir: CANDIDATE_DATA,
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("本机位置已通过校验并保存"));

    expect(dirInput().value).toBe("");
    expect(exeInput().value).toBe("  ");
  });

  it("失败后再次提交且第二次返回已核实结果：错误清除、提示成功并清空已提交输入", async () => {
    let attempt = 0;
    installSettingsFetch({
      probe: () => {
        attempt += 1;
        return attempt === 1
          ? apiOk(catalogOf([]))
          : apiOk(verifiedCatalog());
      },
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("缺少「WorkBuddy」的条目"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);

    fireEvent.click(saveButton());
    await waitFor(() => expect(probePosts()).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("本机位置已通过校验并保存"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(exeInput().value).toBe("");
    expect(dirInput().value).toBe("");
    expectWorkBuddyCardContains(SUCCESS_DETAIL);
  });
});

describe("AgentLinkSettings 位置校正 · 失败不误清输入、不报已保存", () => {
  it("HTTP 业务失败：显示服务端原因，保留双输入，不更新目录", async () => {
    installSettingsFetch({
      probe: () => apiFail("合成路径校验未通过", "TEST_FAIL", 400),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("本机位置校验未通过：合成路径校验未通过"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain(SUCCESS_DETAIL);
  });

  it("HTTP 成功但返回空条目列表：判失败，保留双输入，不用空目录覆盖原目录", async () => {
    installSettingsFetch({
      probe: () => apiOk({ devices: [LOCAL_DEVICE], entries: [], directReady: false, commandReady: false }),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("缺少「WorkBuddy」的条目，未确认已保存"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    // The previous trusted catalog is still shown (the empty response does not replace it).
    expectWorkBuddyCardContains(OLD_DETAIL);
    expectWorkBuddyCardContains("WorkBuddy.exe");
  });

  it("HTTP 成功但只有其它应用条目（所选应用条目缺失）：判失败并保留双输入", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([entryFor("dsh", { detail: "其它应用的条目" })])),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("缺少「WorkBuddy」的条目，未确认已保存"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain("其它应用的条目");
  });

  it("HTTP 成功但 scope 为空：把条目失败原因展示出来，判失败并保留双输入", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        unverifiedEntry({ detail: "核验未通过（合成驱动不可用）" }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("本机位置校验未通过：核验未通过（合成驱动不可用）"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    // The server's own unverified report is applied: scope is gone and its reason is visible.
    expectWorkBuddyCardContains("未核实（不可绑定）");
    expectWorkBuddyCardContains("核验未通过（合成驱动不可用）");
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain(SUCCESS_DETAIL);
  });

  it("HTTP 成功但 scope 为空且没有 detail：给出通用未核实原因并保留双输入", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([unverifiedEntry({ detail: "" })])),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("服务端未核实「WorkBuddy」的候选位置，未确认已保存"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
  });

  it("应用错配：scope.app 不是所选应用 → 判失败、保留双输入、不采用该响应目录", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("workbuddy", {
          executable: CANDIDATE_EXE,
          dataDir: CANDIDATE_DATA,
          detail: "错配应用条目",
          scope: { app: "codex", deviceId: "local", profileId: "prof-other", workspace: "D:\\synthetic\\workspace\\other" },
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("属于其他应用"));
    expect(screen.getByRole("alert").textContent).toContain("「WorkBuddy」");
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain("错配应用条目");
  });

  it("设备错配：scope.deviceId 不是本机 → 判失败、保留双输入、不采用该响应目录", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("workbuddy", {
          executable: CANDIDATE_EXE,
          dataDir: CANDIDATE_DATA,
          detail: "远端设备条目",
          scope: { app: "workbuddy", deviceId: "node-remote", profileId: "prof-workbuddy", workspace: "D:\\synthetic\\workspace\\remote" },
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("不属于本机设备"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain("远端设备条目");
  });

  it("scope 不完整（缺少工作区）→ 判失败、保留双输入、不采用该响应目录", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("workbuddy", {
          executable: CANDIDATE_EXE,
          dataDir: CANDIDATE_DATA,
          detail: "范围不完整条目",
          scope: { app: "workbuddy", deviceId: "local", profileId: "prof-workbuddy", workspace: "" },
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("核验范围不完整"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain("范围不完整条目");
  });

  it("旧目录覆盖：scope 非空但程序位置仍是旧目录 → 判失败、保留双输入、不覆盖已有目录", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("workbuddy", {
          executable: OLD_EXE,
          dataDir: CANDIDATE_DATA,
          detail: "旧目录响应覆盖样本",
          scope: { app: "workbuddy", deviceId: "local", profileId: "prof-workbuddy", workspace: "D:\\synthetic\\workspace\\workbuddy" },
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("程序位置与提交的候选不一致"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain("旧目录响应覆盖样本");
  });

  it("旧数据目录回显：程序位置匹配但数据目录仍是旧目录 → 判失败并保留双输入", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("workbuddy", {
          executable: CANDIDATE_EXE,
          dataDir: OLD_DATA,
          detail: "旧数据目录回显样本",
          scope: { app: "workbuddy", deviceId: "local", profileId: "prof-workbuddy", workspace: "D:\\synthetic\\workspace\\workbuddy" },
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("数据目录与提交的候选不一致"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain("旧数据目录回显样本");
  });

  it("HTTP 成功但返回的探测结果格式无效 → 判失败并保留双输入", async () => {
    installSettingsFetch({
      probe: () => apiOk({ devices: [LOCAL_DEVICE], entries: "invalid", directReady: false, commandReady: false }),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("格式无效"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
  });
});

describe("AgentLinkSettings 位置校正 · 严格候选路径回显（agy.exe 对照）", () => {
  it("候选 agy.exe 但返回缺路径（即使 scope 非空且 installed=true）→ 判失败、保留输入、不报已保存", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("antigravity", {
          installed: true,
          executable: null,
          dataDir: null,
          detail: "合成缺路径的 agy 条目",
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("antigravity", AGY_EXE, "");

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("程序位置与提交的候选不一致"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(AGY_EXE);
    expect(screen.getByLabelText("Antigravity 探测结果").textContent).not.toContain("合成缺路径的 agy 条目");
  });

  it("候选 agy.exe 但返回同目录另一个程序 Antigravity.exe → 判失败、保留输入、不报已保存", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("antigravity", {
          installed: true,
          executable: AGY_DESKTOP_EXE,
          dataDir: null,
          detail: "合成同目录桌面程序条目",
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("antigravity", AGY_EXE, "");

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("程序位置与提交的候选不一致"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(AGY_EXE);
    expect(screen.getByLabelText("Antigravity 探测结果").textContent).not.toContain("合成同目录桌面程序条目");
  });

  it("候选 agy.exe 但返回其它目录的 agy.exe → 判失败、保留输入、不报已保存", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("antigravity", {
          installed: true,
          executable: AGY_ELSEWHERE,
          dataDir: null,
          detail: "合成其它目录 agy 条目",
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("antigravity", AGY_EXE, "");

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("程序位置与提交的候选不一致"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(AGY_EXE);
    expect(screen.getByLabelText("Antigravity 探测结果").textContent).not.toContain("合成其它目录 agy 条目");
  });

  it("返回完整实际路径 agy.exe 且仅大小写/斜杠写法不同 → 判成功、清对应输入", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("antigravity", {
          installed: true,
          executable: "d:/SYNTHETIC/APPS/agy.exe",
          dataDir: null,
          detail: "合成 agy 实际路径核实通过",
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("antigravity", AGY_EXE, "");

    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("本机位置已通过校验并保存"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(exeInput().value).toBe("");
    expect(dirInput().value).toBe("");
    expect(screen.getByLabelText("Antigravity 探测结果").textContent).toContain("合成 agy 实际路径核实通过");
    expect(probePosts()).toHaveLength(1);
    expect(probePosts()[0]!.body).toEqual({ deviceId: "local", app: "antigravity", executable: AGY_EXE });
  });
});

describe("AgentLinkSettings 位置校正 · 未确认安装、重复矛盾条目与无效数组不得报成功", () => {
  it.each([
    ["installed=false", false],
    ["installed=null", null],
  ] as const)("返回条目未确认安装（%s）但 scope 非空且路径一致 → 判失败、保留双输入、不采用该目录", async (_label, installedValue) => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("workbuddy", {
          installed: installedValue,
          executable: CANDIDATE_EXE,
          dataDir: CANDIDATE_DATA,
          detail: "安装状态未确认条目",
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("未确认已安装"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain("安装状态未确认条目");
  });

  it.each([
    ["核实条目在前、矛盾旧目录条目在后", true],
    ["矛盾旧目录条目在前、核实条目在后", false],
  ] as const)("同一应用重复矛盾条目（%s）→ 判失败、保留双输入、不报成功不崩溃", async (_label, verifiedFirst) => {
    const verified = entryFor("workbuddy", { executable: CANDIDATE_EXE, dataDir: CANDIDATE_DATA, detail: "重复核实候选条目" });
    const contradictory = entryFor("workbuddy", {
      executable: OLD_EXE,
      dataDir: OLD_DATA,
      installed: false,
      scope: null,
      detail: "重复矛盾旧目录条目",
    });
    installSettingsFetch({
      probe: () => apiOk(catalogOf(verifiedFirst ? [verified, contradictory] : [contradictory, verified])),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("包含多个「WorkBuddy」条目，无法确认已保存"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    const card = screen.getByLabelText("WorkBuddy 探测结果").textContent ?? "";
    expect(card).not.toContain("重复核实候选条目");
    expect(card).not.toContain("重复矛盾旧目录条目");
  });

  it("返回的 entries 含无效元素（null、字符串、数字、嵌套数组、缺 app 对象）→ 判失败、保留输入且不崩溃", async () => {
    installSettingsFetch({
      probe: () => apiOk({
        devices: [LOCAL_DEVICE],
        entries: [null, "bad", 42, ["nested"], { detail: "缺少 app" }],
        directReady: false,
        commandReady: false,
      }),
    });
    await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("格式无效"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("本机发现说明")).toBeTruthy();
  });

  it("重新读取返回含无效条目的目录数组 → 报格式错误、保留旧目录、不崩溃", async () => {
    installSettingsFetch({
      reload: () => apiOk({ devices: [LOCAL_DEVICE], entries: [null, "bad", 7, { nope: true }], directReady: false, commandReady: false }),
    });
    await renderSettings();
    expectWorkBuddyCardContains(OLD_DETAIL);

    fireEvent.click(screen.getByRole("button", { name: "重新读取已有结果" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("读取本机探测结果失败：返回的探测结果格式无效。"));
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("本机发现说明")).toBeTruthy();
    expect(postCalls()).toHaveLength(0);
  });

  it("数据目录严格匹配候选：返回候选下钻的 .zcode 子目录而非候选本身 → 判失败、保留双输入", async () => {
    installSettingsFetch({
      probe: () => apiOk(catalogOf([
        entryFor("zcode", {
          installed: true,
          executable: null,
          dataDir: `${CANDIDATE_DATA}\\.zcode`,
          detail: "合成下钻数据目录条目",
        }),
      ])),
    });
    await renderSettings();
    await fillCandidateAndSave("zcode", "  ", CANDIDATE_DATA);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("数据目录与提交的候选不一致"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe("  ");
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expect(screen.getByLabelText("ZCode 探测结果").textContent).not.toContain("合成下钻数据目录条目");
  });
});

describe("AgentLinkSettings 位置校正 · 迟到响应与旧目录不得覆盖新状态", () => {
  it("保存中切走再切回：迟到的保存响应被丢弃，不清输入、不报成功，随后读取最新目录", async () => {
    const postDef = deferredResponse();
    const reloadDef = deferredResponse();
    let catalogReads = 0;
    installFetch((call) => {
      if (call.method === "GET" && call.path === CATALOG_PATH) {
        catalogReads += 1;
        return catalogReads === 1 ? apiOk(oldCatalog()) : reloadDef.promise;
      }
      if (call.method === "POST" && call.path === PROBE_PATH) return postDef.promise;
      return undefined;
    });
    const view = await renderSettings();
    await fillCandidateAndSave("workbuddy", CANDIDATE_EXE, CANDIDATE_DATA);
    expect(probePosts()).toHaveLength(1);
    expect(exeInput().disabled).toBe(true);

    // Leave and re-enter the active section while the save request is still in flight.
    view.rerender(<AgentLinkSettings isActive={false} />);
    view.rerender(<AgentLinkSettings isActive />);
    // The in-flight save still holds the lock: no additional catalog read is issued yet.
    expect(getCount()).toBe(1);

    // The late save response carries a fully "verified" new-directory catalog, but it belongs to
    // the previous activation and must be discarded without clearing the inputs or claiming success.
    await act(async () => { postDef.resolve(apiOk(verifiedCatalog({ detail: "迟到的保存响应不得应用" }))); });
    await waitFor(() => expect(getCount()).toBe(2));
    expectNoSavedClaim();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain("迟到的保存响应不得应用");

    // The deferred reload is the newer state and may be applied.
    await act(async () => { reloadDef.resolve(apiOk(catalogOf([entryFor("workbuddy", { executable: OLD_EXE, dataDir: OLD_DATA, detail: "重新读取后的目录" })]))); });
    await waitFor(() => expectWorkBuddyCardContains("重新读取后的目录"));
    expectNoSavedClaim();
    expect(exeInput().value).toBe(CANDIDATE_EXE);
    expect(dirInput().value).toBe(CANDIDATE_DATA);
    expect(probePosts()).toHaveLength(1);
    expect(postCalls().every((call) => call.path === PROBE_PATH)).toBe(true);
  });

  it("全量探测中切走再切回：迟到的旧目录探测响应被丢弃，不覆盖随后读取的新目录", async () => {
    const probeDef = deferredResponse();
    const reloadDef = deferredResponse();
    let catalogReads = 0;
    installFetch((call) => {
      if (call.method === "GET" && call.path === CATALOG_PATH) {
        catalogReads += 1;
        return catalogReads === 1 ? apiOk(oldCatalog()) : reloadDef.promise;
      }
      if (call.method === "POST" && call.path === PROBE_PATH) return probeDef.promise;
      return undefined;
    });
    const view = await renderSettings();
    expect(getCount()).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "探测本机应用" }));
    await waitFor(() => expect(probePosts()).toHaveLength(1));
    expect(probePosts()[0]!.body).toEqual({ deviceId: "local" });

    view.rerender(<AgentLinkSettings isActive={false} />);
    view.rerender(<AgentLinkSettings isActive />);
    expect(getCount()).toBe(1);

    await act(async () => {
      probeDef.resolve(apiOk(catalogOf([entryFor("workbuddy", { executable: OLD_EXE, dataDir: OLD_DATA, detail: "迟到的全量探测旧目录响应" })])));
    });
    await waitFor(() => expect(getCount()).toBe(2));
    expect(screen.queryByText(/本机探测已完成/)).toBeNull();
    expectWorkBuddyCardContains(OLD_DETAIL);
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain("迟到的全量探测旧目录响应");

    await act(async () => {
      reloadDef.resolve(apiOk(catalogOf([entryFor("workbuddy", { executable: CANDIDATE_EXE, dataDir: CANDIDATE_DATA, detail: "重新读取后的新目录" })])));
    });
    await waitFor(() => expectWorkBuddyCardContains("重新读取后的新目录"));
    expect(screen.queryByText(/本机探测已完成/)).toBeNull();
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain(OLD_DETAIL);
    expect(probePosts()).toHaveLength(1);
  });

});
