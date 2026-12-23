/**
 * P5-A-0 host wiring: the shadow-proposal store/scheduler/inbox exist only when the enabled
 * companion-v2.json also sets autonomy.enabled:true. Default missing/false leaves everything
 * unconstructed (no timer, no row, no model); the enabled host uses only the deterministic
 * no-op planner (never a provider).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* ignore */ } }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-autonomy-host-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function hostContext() {
  const llmCalls: unknown[] = [];
  const ctx = {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
    llm: { async *stream(args: unknown) { llmCalls.push(args); yield { type: "text-delta", delta: "{}" }; yield { type: "finish", reason: { kind: "stop" } }; } },
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
  return { ctx, llmCalls };
}

function enabledHostConfig(autonomy?: unknown): Record<string, unknown> {
  const config: Record<string, unknown> = {
    enabled: true,
    context: {
      inputWindowTokens: 14_848, outputReserveTokens: 1_024, safetyMarginTokens: 512,
      toolSchemaReserveTokens: 0, stream: false, windowSource: "host-autonomy-test-window",
    },
    attempt: false,
  };
  if (autonomy !== undefined) config.autonomy = autonomy;
  return config;
}

function count(db: DatabaseSync, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number } | undefined)?.n ?? 0);
}

describe("P5-A-0 companion autonomy host wiring — default off, no model", () => {
  it("H01: no companion-v2.json -> no autonomy store/scheduler/inbox and zero rows", async () => {
    const dir = tempDir("off");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, { dataDir: dir, aiWorkerEnabled: false });
      expect(handle.companionAutonomyStore).toBeUndefined();
      expect(handle.companionAutonomyScheduler).toBeUndefined();
      expect(handle.companionAutonomyInbox).toBeUndefined();
      expect(host.llmCalls).toHaveLength(0);
      await handle.disposeAsync();
      handle = undefined;
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(count(db, "sf_autonomy_contracts")).toBe(0);
        expect(count(db, "sf_autonomy_candidates")).toBe(0);
        expect(count(db, "sf_autonomy_proposals")).toBe(0);
      } finally { db.close(); }
    } finally { try { await handle?.disposeAsync(); } catch { /* ignore */ } }
  }, 30_000);

  it("H02: Companion V2 enabled but autonomy absent or false -> all undefined (default off)", async () => {
    for (const autonomy of [undefined, { enabled: false }]) {
      const dir = tempDir("absent");
      writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig(autonomy)), "utf8");
      const host = hostContext();
      let handle: SuperfishRuntimeHandle | undefined;
      try {
        handle = applyForTest(host.ctx as never, { dataDir: dir, aiWorkerEnabled: false });
        expect(handle.companionAutonomyStore).toBeUndefined();
        expect(handle.companionAutonomyScheduler).toBeUndefined();
        expect(handle.companionAutonomyInbox).toBeUndefined();
      } finally { try { await handle?.disposeAsync(); } catch { /* ignore */ } }
    }
  }, 60_000);

  it("H03: Companion V2 + autonomy.enabled:true constructs the shadow objects; default no-op tick is no_contract, zero model calls", async () => {
    const dir = tempDir("on");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, { dataDir: dir, aiWorkerEnabled: false });
      expect(handle.companionAutonomyStore).toBeDefined();
      expect(handle.companionAutonomyScheduler).toBeDefined();
      expect(handle.companionAutonomyInbox).toBeDefined();
      await expect(handle.companionAutonomyScheduler!.tick()).resolves.toEqual({ skipped: "no_contract" });
      expect(handle.companionAutonomyInbox!.list().total).toBe(0);
      expect(host.llmCalls).toHaveLength(0);
      expect(handle.companionAutonomyStore!.listContracts()).toHaveLength(0);
    } finally { try { await handle?.disposeAsync(); } catch { /* ignore */ } }
  }, 30_000);
});
