import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectIntakeError, ProjectIntakeService } from "../../src/app/onboarding/project-intake/intake-service.ts";
import { handleOnboardingPhase1ProjectRoutes } from "../../src/host/routes/onboarding-phase1-project.ts";
import { createIntakeFixture, type IntakeFixture } from "../onboarding-project-intake/fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length) cleanups.pop()!();
});

function fixture(): IntakeFixture {
  const f = createIntakeFixture();
  cleanups.push(() => f.cleanup());
  return f;
}

async function callProjectRoute(f: IntakeFixture, subpath: string, body: Record<string, unknown>) {
  const replies: Array<{ status: number; ok: boolean; data: unknown; error: unknown }> = [];
  const ctx = {
    workspaceRegistry: f.host.workspaceRegistry,
    sessionController: f.host.sessionController,
    sessionPersistence: f.host.sessionPersistence,
    sessionQuery: f.host.sessionQuery,
    llm: f.host.llm,
    agentDefaultModel: f.host.agentDefaultModel,
    get(name: string) { return (ctx as unknown as Record<string, unknown>)[name] ?? null; },
  };
  const rctx = {
    method: "POST",
    subpath,
    seg: subpath.split("/").filter(Boolean),
    sp: new URLSearchParams(),
    isOwner: true,
    deps: { engine: f.intakeEngine, controlDb: f.storage.controlDb, dataDir: f.dir, library: f.library, ctx },
    outbox: { flush: async () => undefined },
    panelAttribution: () => f.attribution,
    requireOwner: () => true,
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => { replies.push({ status, ok, data, error }); },
  } as never;
  await handleOnboardingPhase1ProjectRoutes(rctx);
  expect(replies).toHaveLength(1);
  return replies[0]!;
}

describe("P2-6 project service and routes use the shared first-run sanitizer", () => {
  it("analyze sanitizes ProjectIntakeError paths while preserving Chinese business text, and gives unknown model errors a fixed fallback", async () => {
    const f = fixture();
    const proto = ProjectIntakeService.prototype as unknown as {
      analyzeUnlocked(body: Record<string, unknown>): Promise<unknown>;
    };
    const spy = vi.spyOn(proto, "analyzeUnlocked");
    spy.mockRejectedValueOnce(new ProjectIntakeError(
      "MODEL_DRAFT_REJECTED",
      "模型归纳结果不合法，失败日志位于 C:\\Users\\secret-user\\private\\model.log",
      502,
    ));
    let businessError: unknown;
    try {
      await f.service.analyze({ clientRequestId: "req-sanitize-business", workspaceIds: ["ws-a"] });
    } catch (error) {
      businessError = error;
    }
    expect(businessError).toBeInstanceOf(ProjectIntakeError);
    const business = businessError as ProjectIntakeError;
    expect(business.code).toBe("MODEL_DRAFT_REJECTED");
    expect(business.status).toBe(502);
    expect(business.message).toContain("模型归纳结果不合法");
    expect(business.message).not.toContain("secret-user");
    expect(business.message).not.toMatch(/[A-Za-z]:[\\/]/);

    spy.mockRejectedValueOnce(new Error("模型流失败 C:\\Users\\secret-user\\model.log\n    at stream (C:\\src\\a.ts:1:2)"));
    await expect(f.service.analyze({ clientRequestId: "req-sanitize-unknown", workspaceIds: ["ws-a"] }))
      .rejects.toMatchObject({ code: "PROJECT_INTAKE_FAILED", status: 500, message: "项目创建流程暂时没有完成，请稍后重试。" });
  });

  it("commit create failure and STATE_PERSIST_FAILED never expose absolute paths", async () => {
    const f = fixture();
    await f.service.analyze({ clientRequestId: "req-sanitize-commit", workspaceIds: ["ws-a"], sessionIds: [] });
    const createSpy = vi.spyOn(f.engine, "createProject").mockImplementation(() => {
      throw new Error("创建项目事务失败：无法写入 C:\\Users\\secret-user\\data\\control.sqlite");
    });
    try {
      let createError: unknown;
      try {
        await f.service.commit({
          clientRequestId: "req-sanitize-commit",
          draft: {
            name: "脱敏验证项目", goalText: "验证路径不泄漏",
            selectedSessionIds: ["host-s1"], sessionBots: { "host-s1": "bot-flagship" },
          },
        });
      } catch (error) {
        createError = error;
      }
      expect(createError).toBeInstanceOf(ProjectIntakeError);
      expect((createError as ProjectIntakeError).code).toBe("PROJECT_CREATE_FAILED");
      expect((createError as Error).message).toContain("创建项目事务失败");
      expect((createError as Error).message).not.toContain("secret-user");
      expect((createError as Error).message).not.toContain("control.sqlite");
    } finally {
      createSpy.mockRestore();
    }

    await f.service.analyze({ clientRequestId: "req-sanitize-persist", workspaceIds: ["ws-a"], sessionIds: [] });
    const persistSpy = vi.spyOn(f.engine, "updateSettings").mockImplementation(() => {
      throw Object.assign(new Error("EBUSY: resource busy or locked, open 'C:\\Users\\secret-user\\state.db'"), { code: "EBUSY" });
    });
    try {
      let persistError: unknown;
      try {
        await f.service.commit({
          clientRequestId: "req-sanitize-persist",
          draft: { name: "持久化脱敏", goalText: "", selectedSessionIds: ["host-s1"], sessionBots: { "host-s1": "bot-flagship" } },
        });
      } catch (error) {
        persistError = error;
      }
      expect(persistError).toBeInstanceOf(ProjectIntakeError);
      const err = persistError as ProjectIntakeError;
      expect(err.code).toBe("STATE_PERSIST_FAILED");
      expect(err.message).toContain("本次进度未能保存，请稍后重试。");
      expect(err.message).not.toContain("secret-user");
      expect(err.message).not.toContain("C:\\");
    } finally {
      persistSpy.mockRestore();
    }
  });

  it("route fail() and generic PROJECT_INTAKE_FAILED responses never leak injected path-bearing exceptions", async () => {
    const f = fixture();
    // Simulate an error whose message was mutated after construction (or came from another module
    // instance): route fail() must independently sanitize its outbound envelope.
    const domainError = new ProjectIntakeError("PROJECT_CREATE_FAILED", "初始业务提示", 500);
    domainError.message = "项目写入失败，目标位于 /Users/secret-user/private/project.db 请检查目录";
    vi.spyOn(ProjectIntakeService.prototype, "analyze").mockRejectedValueOnce(domainError);
    const domain = await callProjectRoute(f, "/onboarding-phase1-project/analyze", {
      clientRequestId: "route-sanitize-domain", workspaceIds: ["ws-a"],
    });
    expect(domain.status).toBe(500);
    expect(domain.error).toMatchObject({ code: "PROJECT_CREATE_FAILED", message: expect.stringContaining("项目写入失败") });
    expect(JSON.stringify(domain)).not.toContain("/Users/");
    expect(JSON.stringify(domain)).not.toContain("secret-user");

    vi.mocked(ProjectIntakeService.prototype.analyze).mockRejectedValueOnce(
      new Error("uncaught C:\\Users\\secret-user\\project.db\n    at commit (C:\\app\\intake.ts:99:1)"),
    );
    const generic = await callProjectRoute(f, "/onboarding-phase1-project/analyze", {
      clientRequestId: "route-sanitize-generic", workspaceIds: ["ws-a"],
    });
    expect(generic).toMatchObject({ status: 500, ok: false, error: { code: "PROJECT_INTAKE_FAILED", message: "项目创建流程暂时没有完成，请稍后重试。" } });
    expect(JSON.stringify(generic)).not.toContain("secret-user");
  });
});
