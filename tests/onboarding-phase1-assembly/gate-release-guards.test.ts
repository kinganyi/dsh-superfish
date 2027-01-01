/**
 * Explicit first-run gate release guards for the four onboarding entry points:
 * project `/guide|/analyze|/commit`, memory `/runs/start`, and "never release" routes
 * (catalog, preview, picker, pause/resume/confirm, preferences GET/card, gate GET).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { createIntakeFixture, type IntakeFixture } from "../onboarding-project-intake/fixture.ts";
import {
  createFixture,
  runCleanups,
  type Fixture as MemoryFixture,
} from "../onboarding-memory-intake/helpers.ts";
import { FIRST_RUN_GATE_EXPLICIT_TRIGGERS } from "../../src/app/onboarding/first-run-gate/index.ts";
import {
  defaultGuidePreferences,
  GUIDE_PREFERENCES_SETTINGS_KEY,
} from "../../src/app/onboarding/guide-preferences/contract.ts";
import { callPanel, memoryPanel, OWNER, projectPanel, type GatePort } from "./harness.ts";

const originalGuideDir = process.env.SUPERFISH_GUIDE_WORKSPACE_DIR;
const projectCleanups: Array<() => void> = [];

afterEach(() => {
  while (projectCleanups.length > 0) {
    try {
      projectCleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
  try {
    runCleanups();
  } catch {
    /* best effort */
  }
  if (originalGuideDir === undefined) delete process.env.SUPERFISH_GUIDE_WORKSPACE_DIR;
  else process.env.SUPERFISH_GUIDE_WORKSPACE_DIR = originalGuideDir;
  vi.restoreAllMocks();
});

function projectFixture(): IntakeFixture {
  const f = createIntakeFixture();
  projectCleanups.push(() => f.cleanup());
  process.env.SUPERFISH_GUIDE_WORKSPACE_DIR = join(f.dir, "guide-workspace");
  return f;
}

function memoryFixture(): MemoryFixture {
  return createFixture({ files: { "a.md": "# 标题\n\n正文内容。\n" } });
}

function gateSpy(pending: boolean) {
  const allowExplicit = vi.fn(async (_trigger: string) => ({ changed: true, pending: false as const }));
  const gate: GatePort = {
    readPending: () => pending,
    allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"],
  };
  return { allowExplicit, gate };
}

function memoryRunCount(f: MemoryFixture): number {
  const row = f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_ingest_runs").get() as { n?: unknown };
  return Number(row.n ?? 0);
}

async function waitRunReady(handler: Parameters<typeof callPanel>[0], runId: string, timeoutMs = 6000): Promise<void> {
  const started = Date.now();
  let last = "";
  while (Date.now() - started < timeoutMs) {
    const res = await callPanel(
      handler,
      OWNER,
      "GET",
      `/onboarding/phase1/memory/runs/status?runId=${encodeURIComponent(runId)}`,
    );
    if (res.status === 200) {
      last = String(res.body?.data?.status ?? "");
      if (last === "ready_for_confirm" || last === "completed") return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`memory run did not finish local scan (last=${last})`);
}

describe("explicit gate release · project intake", () => {
  it("guide / analyze / commit each release a pending gate once with onboarding.start_task; catalog never does", async () => {
    const f = projectFixture();
    const { allowExplicit, gate } = gateSpy(true);
    const handler = projectPanel(f, { firstRunGate: gate });

    const catalog = await callPanel(handler, OWNER, "GET", "/onboarding-phase1-project/catalog");
    expect(catalog.status).toBe(200);
    expect(allowExplicit).not.toHaveBeenCalled();

    const guide = await callPanel(handler, OWNER, "POST", "/onboarding-phase1-project/guide", {});
    expect(guide.status).toBe(200);
    expect(guide.body.ok).toBe(true);
    expect(typeof guide.body.data.hostSessionId).toBe("string");
    expect(guide.body.data.workspacePath).toBe(join(f.dir, "guide-workspace"));
    expect(allowExplicit).toHaveBeenCalledTimes(1);
    expect(allowExplicit.mock.calls).toEqual([[FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask]]);
    expect(f.createCalls).toHaveLength(1);

    allowExplicit.mockClear();
    const analyze = await callPanel(handler, OWNER, "POST", "/onboarding-phase1-project/analyze", {
      clientRequestId: "gate-analysis-1",
      workspaceIds: ["ws-a"],
      sessionIds: [],
    });
    expect(analyze.status).toBe(200);
    expect(analyze.body.ok).toBe(true);
    expect(analyze.body.data.draft.name).toBeTruthy();
    expect(allowExplicit).toHaveBeenCalledTimes(1);
    expect(allowExplicit).toHaveBeenCalledWith(FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask);

    allowExplicit.mockClear();
    const commit = await callPanel(handler, OWNER, "POST", "/onboarding-phase1-project/commit", {
      clientRequestId: "gate-analysis-1",
      draft: {
        name: "门槛放行项目",
        goalText: "验证显式放行后创建",
        selectedSessionIds: ["host-s1"],
        sessionBots: { "host-s1": "bot-flagship" },
      },
    });
    expect(commit.status).toBe(200);
    expect(commit.body.ok).toBe(true);
    expect(commit.body.data.status).toBe("completed");
    expect(commit.body.data.project.key).toBeTruthy();
    expect(allowExplicit).toHaveBeenCalledTimes(1);
    expect(allowExplicit).toHaveBeenCalledWith(FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask);
  });

  it("when readPending() is false, guide/analyze never call allowExplicit and still succeed", async () => {
    const f = projectFixture();
    const { allowExplicit, gate } = gateSpy(false);
    const handler = projectPanel(f, { firstRunGate: gate });

    const guide = await callPanel(handler, OWNER, "POST", "/onboarding-phase1-project/guide", {});
    expect(guide.status).toBe(200);
    expect(guide.body.ok).toBe(true);
    const analyze = await callPanel(handler, OWNER, "POST", "/onboarding-phase1-project/analyze", {
      clientRequestId: "legacy-analysis-1",
      workspaceIds: ["ws-a"],
      sessionIds: [],
    });
    expect(analyze.status).toBe(200);
    expect(analyze.body.ok).toBe(true);
    expect(allowExplicit).not.toHaveBeenCalled();

    // No injected port (legacy host / tests) also keeps the original flow working.
    const noGateHandler = projectPanel(f);
    const noGate = await callPanel(noGateHandler, OWNER, "POST", "/onboarding-phase1-project/guide", {});
    expect(noGate.status).toBe(200);
    expect(allowExplicit).not.toHaveBeenCalled();
  });

  it("allowExplicit throw or invalid outcome fails guide with 500 FIRST_RUN_GATE_RESUME_FAILED and never runs prepareGuide", async () => {
    const f = projectFixture();
    let outcome: () => Promise<unknown> = async () => {
      throw new Error("resume failed");
    };
    const allowExplicit = vi.fn((_trigger: string) => outcome());
    const handler = projectPanel(f, {
      firstRunGate: {
        readPending: () => true,
        allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"],
      },
    });

    const guide = await callPanel(handler, OWNER, "POST", "/onboarding-phase1-project/guide", {});
    expect(guide.status).toBe(500);
    expect(guide.body.ok).toBe(false);
    expect(guide.body.data).toBeNull();
    expect(guide.body.error.code).toBe("FIRST_RUN_GATE_RESUME_FAILED");
    expect(guide.body.error.message).toBe("首启后台恢复未完成，请稍后重试。");
    expect(allowExplicit).toHaveBeenCalledTimes(1);
    expect(allowExplicit).toHaveBeenCalledWith(FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask);
    expect(f.registryResolveCalls).toHaveLength(0);
    expect(f.registryCreateCalls).toHaveLength(0);
    expect(f.createCalls).toHaveLength(0);

    // Invalid outcome (still pending / changed not boolean) is also rejected honestly.
    allowExplicit.mockClear();
    outcome = async () => ({ changed: true, pending: true });
    const invalid = await callPanel(handler, OWNER, "POST", "/onboarding-phase1-project/guide", {});
    expect(invalid.status).toBe(500);
    expect(invalid.body.ok).toBe(false);
    expect(invalid.body.error.code).toBe("FIRST_RUN_GATE_RESUME_FAILED");
    expect(f.registryResolveCalls).toHaveLength(0);
    expect(f.registryCreateCalls).toHaveLength(0);
    expect(f.createCalls).toHaveLength(0);
  });

  it("preferences GET and card dismiss never release a pending gate", async () => {
    const f = projectFixture();
    const { allowExplicit, gate } = gateSpy(true);
    const handler = projectPanel(f, { firstRunGate: gate });

    const read = await callPanel(handler, OWNER, "GET", "/onboarding/guide-preferences");
    expect(read.status).toBe(200);
    expect(read.body.data.preferences).toEqual(defaultGuidePreferences());
    expect(allowExplicit).not.toHaveBeenCalled();

    const dismiss = await callPanel(handler, OWNER, "POST", "/onboarding/guide-preferences/card", {
      version: "phase1",
      action: "dismiss",
    });
    expect(dismiss.status).toBe(200);
    expect(dismiss.body.ok).toBe(true);
    expect(dismiss.body.data.preferences.card_dismissed).toBe(true);
    expect(f.storage.getSetting(GUIDE_PREFERENCES_SETTINGS_KEY)).toMatchObject({
      card_dismissed: true,
      card_dismissed_version: "phase1",
    });
    expect(allowExplicit).not.toHaveBeenCalled();
  });
});

describe("explicit gate release · memory intake", () => {
  it("runs/start releases a pending gate exactly once with onboarding.start_task; readPending false never calls allowExplicit", async () => {
    const f = memoryFixture();
    const { allowExplicit, gate } = gateSpy(true);
    const handler = memoryPanel(f, { firstRunGate: gate });

    const started = await callPanel(handler, OWNER, "POST", "/onboarding/phase1/memory/runs/start", {
      directoryName: f.handle,
      allowAiAnalysis: false,
    });
    expect(started.status).toBe(200);
    expect(started.body.ok).toBe(true);
    const runId = String(started.body.data.runId);
    expect(runId).toMatch(/^mi_/);
    expect(allowExplicit).toHaveBeenCalledTimes(1);
    expect(allowExplicit.mock.calls).toEqual([[FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask]]);
    expect(memoryRunCount(f)).toBe(1);
    await waitRunReady(handler, runId);
    expect(allowExplicit).toHaveBeenCalledTimes(1);

    const rf = memoryFixture();
    const falseSpy = gateSpy(false);
    const falseHandler = memoryPanel(rf, { firstRunGate: falseSpy.gate });
    const started2 = await callPanel(falseHandler, OWNER, "POST", "/onboarding/phase1/memory/runs/start", {
      directoryName: rf.handle,
      allowAiAnalysis: false,
    });
    expect(started2.status).toBe(200);
    expect(started2.body.ok).toBe(true);
    expect(falseSpy.allowExplicit).not.toHaveBeenCalled();
    await waitRunReady(falseHandler, String(started2.body.data.runId));
    expect(falseSpy.allowExplicit).not.toHaveBeenCalled();
    expect(memoryRunCount(rf)).toBe(1);
  });

  it("preview, directory pick, pause, resume, confirm and GET never release a pending gate", async () => {
    const f = memoryFixture();
    const { allowExplicit, gate } = gateSpy(true);
    const handler = memoryPanel(f, { firstRunGate: gate });

    const latest = await callPanel(handler, OWNER, "GET", "/onboarding/phase1/memory/runs/latest");
    expect(latest.status).toBe(200);
    expect(latest.body.data).toBeNull();

    const preview = await callPanel(handler, OWNER, "POST", "/onboarding/phase1/memory/preview", {
      directoryName: f.handle,
    });
    expect(preview.status).toBe(200);
    expect(preview.body.ok).toBe(true);
    expect(preview.body.data.totalFiles).toBe(1);
    expect(memoryRunCount(f)).toBe(0);

    const pick = await callPanel(handler, OWNER, "POST", "/onboarding/phase1/memory/directory/pick", {});
    expect(pick.status).toBe(503);
    expect(pick.body.error.code).toBe("DIRECTORY_PICKER_UNAVAILABLE");

    for (const action of ["pause", "resume", "confirm"] as const) {
      const res = await callPanel(handler, OWNER, "POST", `/onboarding/phase1/memory/runs/${action}`, {
        runId: "mi_missing",
      });
      expect(res.status, action).toBe(404);
      expect(res.body.ok, action).toBe(false);
      expect(res.body.error.code, action).toBe("INGEST_RUN_NOT_FOUND");
    }

    expect(allowExplicit).not.toHaveBeenCalled();
    expect(memoryRunCount(f)).toBe(0);
  });

  it("allowExplicit throw or invalid outcome on runs/start returns 500 FIRST_RUN_GATE_RESUME_FAILED and never starts a run", async () => {
    const f = memoryFixture();
    let outcome: () => Promise<unknown> = async () => {
      throw new Error("resume failed");
    };
    const allowExplicit = vi.fn((_trigger: string) => outcome());
    const handler = memoryPanel(f, {
      firstRunGate: {
        readPending: () => true,
        allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"],
      },
    });

    const failed = await callPanel(handler, OWNER, "POST", "/onboarding/phase1/memory/runs/start", {
      directoryName: f.handle,
      allowAiAnalysis: false,
    });
    expect(failed.status).toBe(500);
    expect(failed.body.ok).toBe(false);
    expect(failed.body.data).toBeNull();
    expect(failed.body.error.code).toBe("FIRST_RUN_GATE_RESUME_FAILED");
    expect(failed.body.error.message).toBe("首启后台恢复未完成，请稍后重试。");
    expect(allowExplicit).toHaveBeenCalledTimes(1);
    expect(allowExplicit).toHaveBeenCalledWith(FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask);
    expect(memoryRunCount(f)).toBe(0);

    allowExplicit.mockClear();
    outcome = async () => ({ changed: true, pending: true });
    const invalid = await callPanel(handler, OWNER, "POST", "/onboarding/phase1/memory/runs/start", {
      directoryName: f.handle,
      allowAiAnalysis: false,
    });
    expect(invalid.status).toBe(500);
    expect(invalid.body.ok).toBe(false);
    expect(invalid.body.error.code).toBe("FIRST_RUN_GATE_RESUME_FAILED");
    expect(memoryRunCount(f)).toBe(0);
  });
});
