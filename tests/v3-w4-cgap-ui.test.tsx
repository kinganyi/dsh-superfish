// @vitest-environment jsdom
/**
 * W4 cgap UI — the 7 frontend-missing capabilities mounted on real buttons:
 *   kr.propose / kr.revise / delivery.submit / delivery.withdraw / delivery.reverify /
 *   ai.task.unpark / bot.policy.edit
 *
 * Each suite runs the real component against a mocked fetch and asserts:
 *  - the real HTTP method + URL + JSON body (no fake success);
 *  - HTTP 2xx + ok:true shows the success notice and triggers the refresh callback;
 *  - non-2xx / ok:false shows the backend error.message verbatim and never a success word.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import type { AiTaskDto, PolicyDto, ProjectKeyResultDto } from "../src/client/api.ts";
import { AnalysisLab } from "../src/client/pages/evolution/AnalysisLab.tsx";
import { BotPolicyPanel } from "../src/client/pages/BotPolicyPanel.tsx";
import {
  KrDeliveryReverifyButton,
  KrDeliveryWithdrawButton,
  KrProposeButton,
  KrReviseButton,
  KrSubmitDeliveryButton,
} from "../src/client/pages/projects/KrLifecycleActions.tsx";

const originalFetch = globalThis.fetch;

interface Call {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}

function apiOk(data: unknown, status = 200): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 1 } }, status);
}

function apiFail(message: string, status = 500, code = "W4_TEST_FAIL"): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 1 } }, status);
}

function installFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ url, method, body });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return calls;
}

function makeKr(over: Partial<ProjectKeyResultDto> = {}): ProjectKeyResultDto {
  return {
    krId: "kr-1",
    title: "原关键成果",
    deliverable: "原交付物",
    visibleOutcome: "原最终结果",
    acceptance: "原验收标准",
    dueAt: null,
    version: 7,
    lifecycle: "active",
    requiredKinds: ["link", "path"],
    ...over,
  } as unknown as ProjectKeyResultDto;
}

function fillProposeForm(dialog: HTMLElement): void {
  fireEvent.change(within(dialog).getByLabelText("关键成果标题"), { target: { value: "发布 3.0 报告" } });
  fireEvent.change(within(dialog).getByLabelText("交付什么"), { target: { value: "一份可读的报告" } });
  fireEvent.change(within(dialog).getByLabelText("最终看到什么"), { target: { value: "报告页面" } });
  fireEvent.change(within(dialog).getByLabelText("验收标准"), { target: { value: "报告可打开且数据齐全" } });
}

function assertTextAtLeast15(root: HTMLElement): void {
  const nodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
  let checked = 0;
  for (const el of nodes) {
    const direct = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
    if (!direct) continue;
    if (el.tagName === "OPTION") continue;
    checked += 1;
    const computed = Number.parseFloat(globalThis.getComputedStyle(el).fontSize || "");
    const inline = Number.parseFloat(el.style.fontSize || "");
    const size = Number.isFinite(computed) && computed > 0 ? computed : inline;
    expect(size, `${el.tagName}「${(el.textContent ?? "").slice(0, 24)}」`).toBeGreaterThanOrEqual(15);
  }
  expect(checked).toBeGreaterThan(3);
}

beforeEach(() => {
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  clearSuperfishCache();
  vi.restoreAllMocks();
});

describe("W4 cgap UI · kr.propose", () => {
  it("填齐 4 必填字段 + requiredKinds 后 POST 到 key-result-proposals，成功提示并触发刷新", async () => {
    const calls = installFetch((url, init) => {
      if (String(init?.method).toUpperCase() === "POST" && url === "/superfish/api/projects/p1/key-result-proposals") {
        return apiOk({ proposalId: "pr-1", status: "proposed" }, 201);
      }
      return apiFail("unexpected", 404);
    });
    const onChanged = vi.fn();
    render(<KrProposeButton projectKey="p1" onChanged={onChanged} />);
    expect(calls.length).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "提议关键成果" }));
    const dialog = await screen.findByRole("dialog");
    const linkBox = within(dialog).getByLabelText("链接 link") as HTMLInputElement;
    const pathBox = within(dialog).getByLabelText("文件路径 path") as HTMLInputElement;
    expect(linkBox.checked).toBe(true);
    expect(pathBox.checked).toBe(true);
    fillProposeForm(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));

    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(1));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/superfish/api/projects/p1/key-result-proposals");
    expect(post.body).toMatchObject({
      title: "发布 3.0 报告",
      deliverable: "一份可读的报告",
      visibleOutcome: "报告页面",
      acceptance: "报告可打开且数据齐全",
      requiredKinds: ["link", "path"],
    });
    await screen.findByText("已提交提议，待你确认后生效");
    expect(onChanged).toHaveBeenCalledTimes(1);
    assertTextAtLeast15(document.body);
  });

  it("反假成功：HTTP 409 的 error.message 原样显示，绝不出现「已提交/已成功」", async () => {
    installFetch(() => apiFail("版本冲突，请刷新后再试", 409, "KR_VERSION_CONFLICT"));
    const onChanged = vi.fn();
    render(<KrProposeButton projectKey="p1" onChanged={onChanged} />);
    fireEvent.click(screen.getByRole("button", { name: "提议关键成果" }));
    const dialog = await screen.findByRole("dialog");
    fillProposeForm(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));

    await screen.findByText("版本冲突，请刷新后再试");
    expect(screen.queryByText(/已提交|已成功/)).toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("反假成功：HTTP 200 但 ok:false 仍显示后端错误，不显示成功", async () => {
    installFetch(() => apiFail("提案校验失败：请检查必填字段", 200, "VALIDATION_FAILED"));
    render(<KrProposeButton projectKey="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "提议关键成果" }));
    const dialog = await screen.findByRole("dialog");
    fillProposeForm(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));

    await screen.findByText("提案校验失败：请检查必填字段");
    expect(screen.queryByText(/已提交|已成功/)).toBeNull();
  });

  it("至少勾选一种交付类型：两个都不选时本地拦住，不发 POST", async () => {
    const calls = installFetch(() => apiOk({}));
    render(<KrProposeButton projectKey="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "提议关键成果" }));
    const dialog = await screen.findByRole("dialog");
    fillProposeForm(dialog);
    fireEvent.click(within(dialog).getByLabelText("链接 link"));
    fireEvent.click(within(dialog).getByLabelText("文件路径 path"));
    fireEvent.click(within(dialog).getByRole("button", { name: "提交提议" }));
    await screen.findByText("请至少选择一种交付类型：链接 link 或文件路径 path");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });
});

describe("W4 cgap UI · kr.revise", () => {
  it("预填当前定义；提交 PATCH key-results/:krId，body 带 baseVersion 与 edits", async () => {
    const calls = installFetch((url, init) => {
      if (String(init?.method).toUpperCase() === "PATCH" && url === "/superfish/api/projects/p1/key-results/kr-1") {
        return apiOk({ ...makeKr(), title: "新标题" });
      }
      return apiFail("unexpected", 404);
    });
    const onChanged = vi.fn();
    render(<KrReviseButton projectKey="p1" kr={makeKr()} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("关键成果标题") as HTMLInputElement).value).toBe("原关键成果");
    expect((within(dialog).getByLabelText("交付什么") as HTMLTextAreaElement).value).toBe("原交付物");

    // 没有改动不能提交
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修订" }));
    await screen.findByText("没有改动：请至少修改一项后再提交");
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText("关键成果标题"), { target: { value: "新标题" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修订" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1));
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.url).toBe("/superfish/api/projects/p1/key-results/kr-1");
    expect(patch.body).toEqual({ baseVersion: 7, edits: { title: "新标题" } });
    await screen.findByText("修订已保存");
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("409 版本冲突：显示后端「已被他人修改请刷新」文案并刷新数据", async () => {
    installFetch(() => apiFail("该关键成果已被他人修改，请刷新后再试", 409, "KR_VERSION_CONFLICT"));
    const onChanged = vi.fn();
    render(<KrReviseButton projectKey="p1" kr={makeKr()} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("关键成果标题"), { target: { value: "新标题" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存修订" }));
    await screen.findByText("该关键成果已被他人修改，请刷新后再试");
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.queryByText("修订已保存")).toBeNull();
  });
});

describe("W4 cgap UI · delivery.submit", () => {
  it("只提供 requiredKinds 允许的 kind；提交 POST .../deliveries", async () => {
    const calls = installFetch((url, init) => {
      if (String(init?.method).toUpperCase() === "POST" && url === "/superfish/api/projects/p1/key-results/kr-1/deliveries") {
        return apiOk({ deliveryId: "del-1" }, 201);
      }
      return apiFail("unexpected", 404);
    });
    const onChanged = vi.fn();
    render(<KrSubmitDeliveryButton projectKey="p1" kr={makeKr({ requiredKinds: ["path"] })} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole("button", { name: "提交交付" }));
    const dialog = await screen.findByRole("dialog");
    const select = within(dialog).getByLabelText("交付类型") as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(["path"]);
    fireEvent.change(within(dialog).getByLabelText("交付目标"), { target: { value: "C:\\out\\report.pdf" } });
    fireEvent.change(within(dialog).getByLabelText("交付备注"), { target: { value: "初稿" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "提交交付" }));

    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(1));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/superfish/api/projects/p1/key-results/kr-1/deliveries");
    expect(post.body).toEqual({ kind: "path", target: "C:\\out\\report.pdf", note: "初稿" });
    await screen.findByText("交付已提交");
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("link/path 都可选时默认 link；失败时显示真实 error.message", async () => {
    installFetch(() => apiFail("交付目标校验失败：不是合法链接", 400, "INVALID_LINK_TARGET"));
    render(<KrSubmitDeliveryButton projectKey="p1" kr={makeKr()} />);
    fireEvent.click(screen.getByRole("button", { name: "提交交付" }));
    const dialog = await screen.findByRole("dialog");
    const select = within(dialog).getByLabelText("交付类型") as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(["link", "path"]);
    expect(select.value).toBe("link");
    fireEvent.change(within(dialog).getByLabelText("交付目标"), { target: { value: "not-a-link" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "提交交付" }));
    await screen.findByText("交付目标校验失败：不是合法链接");
    expect(screen.queryByText("交付已提交")).toBeNull();
  });
});

describe("W4 cgap UI · delivery.withdraw / delivery.reverify", () => {
  it("撤回二次确认后 POST .../deliveries/:id/withdraw（body {}）并显示成功", async () => {
    const calls = installFetch((url, init) => {
      if (String(init?.method).toUpperCase() === "POST" && url === "/superfish/api/projects/p1/key-results/kr-1/deliveries/del-1/withdraw") {
        return apiOk({ deliveryId: "del-1", lifecycle: "withdrawn" });
      }
      return apiFail("unexpected", 404);
    });
    const onChanged = vi.fn();
    render(<KrDeliveryWithdrawButton projectKey="p1" krId="kr-1" deliveryId="del-1" onChanged={onChanged} />);
    fireEvent.click(screen.getByRole("button", { name: "撤回" }));
    await screen.findByText("确认撤回该次交付？");
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "确认撤回" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(1));
    expect(calls[0]!.url).toBe("/superfish/api/projects/p1/key-results/kr-1/deliveries/del-1/withdraw");
    expect(calls[0]!.body).toEqual({});
    await screen.findByText("已撤回该次交付");
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("重验 POST .../deliveries/:id/reverify（body {}）；失败如实显示", async () => {
    const calls = installFetch((url, init) => {
      if (String(init?.method).toUpperCase() === "POST" && url === "/superfish/api/projects/p1/key-results/kr-1/deliveries/del-1/reverify") {
        return apiOk({ deliveryId: "del-1", changed: false, code: "OK" });
      }
      return apiFail("unexpected", 404);
    });
    const onChanged = vi.fn();
    render(<KrDeliveryReverifyButton projectKey="p1" krId="kr-1" deliveryId="del-1" onChanged={onChanged} />);
    fireEvent.click(screen.getByRole("button", { name: "重验" }));
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]!.url).toBe("/superfish/api/projects/p1/key-results/kr-1/deliveries/del-1/reverify");
    expect(calls[0]!.body).toEqual({});
    await screen.findByText("已重验：证据有效");
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("重验失败显示后端错误文案", async () => {
    installFetch(() => apiFail("交付证据校验器未挂载，无法重验文件", 503, "KR_DELIVERY_VERIFIER_UNAVAILABLE"));
    render(<KrDeliveryReverifyButton projectKey="p1" krId="kr-1" deliveryId="del-1" />);
    fireEvent.click(screen.getByRole("button", { name: "重验" }));
    await screen.findByText("交付证据校验器未挂载，无法重验文件");
    expect(screen.queryByText(/已重验/)).toBeNull();
  });
});

function makeTask(over: Partial<AiTaskDto> = {}): AiTaskDto {
  return {
    taskId: "task-1",
    kind: "judge",
    scope: "global",
    status: "parked",
    estimateUnits: 1,
    actualUnits: null,
    deciderId: null,
    targetRef: null,
    parkReason: "budget_exhausted",
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
    ...over,
  } as AiTaskDto;
}

function analysisLabProps(tasks: readonly AiTaskDto[]): Parameters<typeof AnalysisLab>[0] {
  return {
    analysis: null,
    memoryCount: 0,
    backfill: null,
    isPolling: false,
    tasks,
    taskError: null,
    busyId: null,
    ticking: false,
    onTick: () => {},
    onPull: () => {},
    onAbort: () => {},
    corpusOrder: "newest",
    onCorpusOrder: () => {},
    includeSubagents: false,
    onIncludeSubagents: () => {},
    autoRuns: [],
    startingAuto: null,
    onAutoStart: () => {},
    onAutoStop: () => {},
  };
}

describe("W4 cgap UI · ai.task.unpark", () => {
  it("仅 parked 任务有重新排队；点击 POST /superfish/api/evolution/tasks/:id/unpark {action:'requeue'}", async () => {
    const calls = installFetch((url, init) => {
      if (String(init?.method).toUpperCase() === "POST" && url === "/superfish/api/evolution/tasks/task-1/unpark") {
        return apiOk({ taskId: "task-1", status: "queued", action: "requeue" });
      }
      return apiFail("unexpected", 404);
    });
    render(<AnalysisLab {...analysisLabProps([makeTask(), makeTask({ taskId: "task-2", status: "done", parkReason: null })])} />);
    fireEvent.click(screen.getByRole("button", { name: /后台任务/ }));
    const requeue = screen.getAllByRole("button", { name: "重新排队" });
    expect(requeue).toHaveLength(1);
    fireEvent.click(requeue[0]!);
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]!.url).toBe("/superfish/api/evolution/tasks/task-1/unpark");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.body).toEqual({ action: "requeue" });
    await screen.findByText("已重新排队，等待执行");
  });

  it("处置关闭需二次确认，确认后 POST action:'dismiss'", async () => {
    const calls = installFetch((url, init) => {
      if (String(init?.method).toUpperCase() === "POST" && url === "/superfish/api/evolution/tasks/task-1/unpark") {
        return apiOk({ taskId: "task-1", status: "expired", action: "dismiss" });
      }
      return apiFail("unexpected", 404);
    });
    render(<AnalysisLab {...analysisLabProps([makeTask()])} />);
    fireEvent.click(screen.getByRole("button", { name: /后台任务/ }));
    fireEvent.click(screen.getByRole("button", { name: "处置关闭" }));
    await screen.findByText("确认处置关闭该任务？");
    expect(calls.length).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "确认关闭" }));
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]!.body).toEqual({ action: "dismiss" });
    await screen.findByText("已处置关闭");
  });

  it("unpark 失败显示真实 error.message，不显示成功", async () => {
    installFetch(() => apiFail("该任务已不在暂停状态", 409, "AI_TASK_STATE_CONFLICT"));
    render(<AnalysisLab {...analysisLabProps([makeTask()])} />);
    fireEvent.click(screen.getByRole("button", { name: /后台任务/ }));
    fireEvent.click(screen.getByRole("button", { name: "重新排队" }));
    await screen.findByText("该任务已不在暂停状态");
    expect(screen.queryByText("已重新排队，等待执行")).toBeNull();
  });
});

const POLICY_BOT1_A: PolicyDto = {
  policyId: "pol-1", subjectKind: "bot", subjectId: "bot1", capability: "memory.write",
  scopeKind: "global", scopeId: "*", effect: "allow", grantedBy: "owner",
  grantedAt: "2026-12-27T00:00:00.000Z", revokedAt: null, reason: "bot1 允许写记忆",
};
const POLICY_BOT1_B: PolicyDto = {
  policyId: "pol-2", subjectKind: "bot", subjectId: "bot1", capability: "file.read",
  scopeKind: "project", scopeId: "proj-1", effect: "deny", grantedBy: "owner",
  grantedAt: "2026-12-27T00:00:00.000Z", revokedAt: null, reason: "bot1 禁止读文件",
};
const POLICY_BOT2: PolicyDto = {
  policyId: "pol-3", subjectKind: "bot", subjectId: "bot2", capability: "only.bot2.cap",
  scopeKind: "global", scopeId: "*", effect: "allow", grantedBy: "owner",
  grantedAt: "2026-12-27T00:00:00.000Z", revokedAt: null, reason: "bot2 rule",
};
const POLICY_HUMAN: PolicyDto = {
  policyId: "pol-4", subjectKind: "panel", subjectId: "panel-1", capability: "only.panel.cap",
  scopeKind: "global", scopeId: "*", effect: "allow", grantedBy: "owner",
  grantedAt: "2026-12-27T00:00:00.000Z", revokedAt: null, reason: "panel rule",
};

describe("W4 cgap UI · bot.policy.edit", () => {
  it("只显示当前 BOT 的规则（bot1 两条）；填表后 POST /policies 携带 subjectKind:'bot'、subjectId:'bot1'、所选 effect", async () => {
    let store: PolicyDto[] = [POLICY_BOT1_A, POLICY_BOT1_B, POLICY_BOT2, POLICY_HUMAN];
    const calls = installFetch((url, init) => {
      const method = String(init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url === "/superfish/api/policies") return apiOk(store);
      if (method === "POST" && url === "/superfish/api/policies") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const added = {
          policyId: "pol-new",
          subjectKind: "bot",
          subjectId: String(body.subjectId),
          capability: String(body.capability),
          scopeKind: String(body.scopeKind),
          scopeId: String(body.scopeId),
          effect: body.effect === "deny" ? "deny" : "allow",
          grantedBy: "owner",
          grantedAt: "2026-12-27T00:00:00.000Z",
          revokedAt: null,
          reason: String(body.reason ?? ""),
        } as PolicyDto;
        store = [...store, added];
        return apiOk(added, 201);
      }
      return apiFail("unexpected", 404);
    });

    const { container } = render(<BotPolicyPanel botId="bot1" botName="一号伙伴" />);
    await screen.findByText("memory.write");
    expect(screen.getByText("file.read")).toBeTruthy();
    expect(screen.queryByText("only.bot2.cap")).toBeNull();
    expect(screen.queryByText("only.panel.cap")).toBeNull();
    expect(screen.getAllByRole("row")).toHaveLength(3); // header + bot1 两条
    expect(container.querySelector('button[data-sf-cap="bot.policy.edit"]')).toBeTruthy();

    fireEvent.change(screen.getByLabelText("能力标识"), { target: { value: "file.write" } });
    fireEvent.change(screen.getByLabelText("效果"), { target: { value: "deny" } });
    fireEvent.change(screen.getByLabelText("范围类型"), { target: { value: "project" } });
    fireEvent.change(screen.getByLabelText("范围 ID"), { target: { value: "proj-42" } });
    fireEvent.change(screen.getByLabelText("原因"), { target: { value: "手动授权测试" } });
    fireEvent.click(screen.getByRole("button", { name: "添加策略规则" }));

    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(1));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/superfish/api/policies");
    expect(post.body).toMatchObject({
      subjectKind: "bot",
      subjectId: "bot1",
      capability: "file.write",
      effect: "deny",
      scopeKind: "project",
      scopeId: "proj-42",
      reason: "手动授权测试",
    });
    await screen.findByText("策略规则已添加。");
    await screen.findByText("file.write");
    expect(calls.filter((c) => c.method === "GET" && c.url === "/superfish/api/policies").length).toBeGreaterThanOrEqual(2);
  });

  it("撤销需二次确认，POST /policies/:id/revoke 后重新拉取", async () => {
    let store: PolicyDto[] = [POLICY_BOT1_A, POLICY_BOT1_B, POLICY_BOT2];
    const calls = installFetch((url, init) => {
      const method = String(init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url === "/superfish/api/policies") return apiOk(store);
      if (method === "POST" && url === "/superfish/api/policies/pol-1/revoke") {
        store = store.map((p) => (p.policyId === "pol-1" ? { ...p, revokedAt: "2026-12-27T01:00:00.000Z" } : p));
        return apiOk({ ...store[0], revokedAt: "2026-12-27T01:00:00.000Z" });
      }
      return apiFail("unexpected", 404);
    });
    render(<BotPolicyPanel botId="bot1" />);
    await screen.findByText("memory.write");
    const revokeButtons = screen.getAllByRole("button", { name: "撤销" });
    expect(revokeButtons.length).toBe(2);
    fireEvent.click(revokeButtons[0]!);
    await screen.findByText("确认撤销该规则？");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "确认撤销" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(1));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/superfish/api/policies/pol-1/revoke");
    expect(post.body).toMatchObject({ reason: "owner_revoke" });
    await screen.findByText("规则已撤销。");
  });

  it("读取策略失败如实显示 error.message，不显示空表成功态", async () => {
    installFetch(() => apiFail("策略列表读取失败：数据库忙", 500, "POLICY_LIST_FAILED"));
    render(<BotPolicyPanel botId="bot1" />);
    await screen.findByText(/策略列表读取失败：数据库忙/);
    expect(screen.queryByText("该 BOT 暂无单独的策略规则。")).toBeNull();
  });
});
