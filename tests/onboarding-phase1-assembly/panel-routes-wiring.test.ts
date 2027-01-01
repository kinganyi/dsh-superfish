/**
 * Real `/superfish/api` dispatch integration for the phase-1 onboarding assembly:
 * preferences / project / memory handlers must be registered in `DOMAIN_ROUTES` (not 404,
 * not swallowed by the `/v3` sample branch) and non-owner writes stay rejected before any
 * handler work or explicit first-run gate release.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { createIntakeFixture, type IntakeFixture } from "../onboarding-project-intake/fixture.ts";
import {
  createFixture,
  runCleanups,
  type Fixture as MemoryFixture,
} from "../onboarding-memory-intake/helpers.ts";
import {
  defaultGuidePreferences,
  GUIDE_PREFERENCES_SETTINGS_KEY,
} from "../../src/app/onboarding/guide-preferences/contract.ts";
import { callPanel, memoryPanel, OWNER, PET, projectPanel, type GatePort } from "./harness.ts";

const projectCleanups: Array<() => void> = [];
const originalGuideDir = process.env.SUPERFISH_GUIDE_WORKSPACE_DIR;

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

describe("onboarding phase1 assembly · real panel dispatch", () => {
  it("serves preferences, gate, project catalog and memory routes via /superfish/api without generic 404", async () => {
    const f = projectFixture();
    const allowExplicit = vi.fn(async () => ({ changed: true, pending: false as const }));
    const gate: GatePort = {
      readPending: () => true,
      allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"],
    };
    const projectHandler = projectPanel(f, { firstRunGate: gate });

    // 1) Guide preferences route registered in DOMAIN_ROUTES (GET is owner-readable).
    const prefs = await callPanel(projectHandler, OWNER, "GET", "/onboarding/guide-preferences");
    expect(prefs.status).toBe(200);
    expect(prefs.body.ok).toBe(true);
    expect(prefs.body.error).toBeNull();
    expect(prefs.body.data.currentVersion).toBe("phase1");
    expect(prefs.body.data.preferences).toEqual(defaultGuidePreferences());
    expect(prefs.text).not.toContain("Unknown SuperFish route");
    expect(allowExplicit).not.toHaveBeenCalled();

    // 2) Existing first-run gate handler still answers in the same dispatch table.
    const gateRes = await callPanel(projectHandler, OWNER, "GET", "/onboarding/phase1/first-run-gate");
    expect(gateRes.status).toBe(200);
    expect(gateRes.body).toMatchObject({ ok: true, data: { pending: true }, error: null });
    expect(allowExplicit).not.toHaveBeenCalled();

    // 3) Project catalog reaches the real project handler (fake host workspaces listed).
    const catalog = await callPanel(projectHandler, OWNER, "GET", "/onboarding-phase1-project/catalog");
    expect(catalog.status).toBe(200);
    expect(catalog.body.ok).toBe(true);
    expect(catalog.body.error).toBeNull();
    expect(Array.isArray(catalog.body.data.workspaces)).toBe(true);
    expect(catalog.body.data.workspaces).toHaveLength(2);
    expect(catalog.text).not.toContain("Unknown SuperFish route");
    expect(allowExplicit).not.toHaveBeenCalled();

    // 4) Memory routes reach the real memory handler (returns its domain result/error code).
    const mf = memoryFixture();
    const memoryHandler = memoryPanel(mf, { firstRunGate: gate });
    const latest = await callPanel(memoryHandler, OWNER, "GET", "/onboarding/phase1/memory/runs/latest");
    expect(latest.status).toBe(200);
    expect(latest.body).toMatchObject({ ok: true, data: null, error: null });
    expect(latest.text).not.toContain("Unknown SuperFish route");

    const missing = await callPanel(
      memoryHandler,
      OWNER,
      "GET",
      "/onboarding/phase1/memory/runs/status?runId=missing",
    );
    expect(missing.status).toBe(404);
    expect(missing.body.ok).toBe(false);
    expect(missing.body.error.code).toBe("INGEST_RUN_NOT_FOUND");
    expect(missing.body.error.code).not.toBe("NOT_FOUND");
    expect(missing.text).not.toContain("Unknown SuperFish route");
    expect(allowExplicit).not.toHaveBeenCalled();
  });

  it("rejects non-owner POSTs on memory start, project guide and preferences card with 403 before any work", async () => {
    const allowExplicit = vi.fn(async () => ({ changed: true, pending: false as const }));
    const gate: GatePort = {
      readPending: () => true,
      allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"],
    };

    const mf = memoryFixture();
    const memoryHandler = memoryPanel(mf, { firstRunGate: gate });
    const startRes = await callPanel(memoryHandler, PET, "POST", "/onboarding/phase1/memory/runs/start", {
      directoryName: mf.handle,
      allowAiAnalysis: false,
    });
    expect(startRes.status).toBe(403);
    expect(startRes.body).toMatchObject({ ok: false, data: null });
    expect(startRes.body.error.code).toBe("OWNER_REQUIRED");
    const runRows = mf.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_ingest_runs").get() as { n: number };
    expect(runRows.n).toBe(0);

    const f = projectFixture();
    const projectHandler = projectPanel(f, { firstRunGate: gate });
    const guideRes = await callPanel(projectHandler, PET, "POST", "/onboarding-phase1-project/guide", {});
    expect(guideRes.status).toBe(403);
    expect(guideRes.body.ok).toBe(false);
    expect(guideRes.body.error.code).toBe("OWNER_REQUIRED");
    expect(f.registryCreateCalls).toHaveLength(0);
    expect(f.registryResolveCalls).toHaveLength(0);
    expect(f.createCalls).toHaveLength(0);

    const cardRes = await callPanel(projectHandler, PET, "POST", "/onboarding/guide-preferences/card", {
      version: "phase1",
      action: "dismiss",
    });
    expect(cardRes.status).toBe(403);
    expect(cardRes.body.ok).toBe(false);
    expect(cardRes.body.error.code).toBe("OWNER_REQUIRED");
    expect(f.storage.getSetting(GUIDE_PREFERENCES_SETTINGS_KEY)).toBeNull();

    expect(allowExplicit).not.toHaveBeenCalled();
  });
});
