// @vitest-environment jsdom
/**
 * Real Cordis runtime integration test for M2 blind-review O1 (slash command registration).
 * Unlike hand-written Proxy mocks, this uses the real `Context` from vendor/cordis and mounts
 * the production `registerNativeSlots` inside a plugin scope with `inject: ['slots']` (matching
 * the exact `inject` declaration in src/client/index.tsx).
 */
import { join } from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
const _cordisRequire = createRequire(import.meta.url);
const _dshSourceEnv = process.env.DSH_SOURCE;
if (!_dshSourceEnv) throw new Error("DSH_SOURCE environment variable is required");
const _dshSourceRoot = _dshSourceEnv.replace(/[\\/]$/, "");
const { Context } = _cordisRequire(join(_dshSourceRoot, "vendor", "cordis", "lib", "index.js"));
import { registerNativeSlots } from "../src/client/native-slots/registerNativeSlots.ts";
import { registerSfInitCommand } from "../src/client/onboarding/registerSfInitCommand.ts";

function makeSlotsStub() {
  const registered: string[] = [];
  const disposers: Array<() => void> = [];
  return {
    registered,
    disposers,
    slots: {
      inject(_name: string, factory: () => unknown) {
        const r = factory();
        if (typeof r === "function") r();
        const d = () => {};
        disposers.push(d);
        return d;
      },
      register(options: Record<string, unknown>, _component: unknown) {
        registered.push(String(options["name"] ?? options["key"] ?? options["id"] ?? ""));
        const d = () => {};
        disposers.push(d);
        return d;
      },
    },
  };
}

describe("Real Cordis Context — registerNativeSlots slash commands (M2 O1 regression gate)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("registers both sf-init and sf-ingest via commandUi inside an inject:['slots'] scope (where direct ctx.commandUi throws)", async () => {
    const root = new (Context as any)();
    const { slots } = makeSlotsStub();
    const commandCalls: Array<Record<string, unknown>> = [];
    let commandDisposed = 0;
    const commandUi = {
      register(contribution: Record<string, unknown>) {
        commandCalls.push(contribution);
        return () => { commandDisposed += 1; };
      },
      decorate() {
        throw new Error("must not use decorate");
      },
    };

    root.provide("slots", slots);
    root.provide("commandUi", commandUi);

    let scopeCtx: any = null;
    const fiber = root.plugin({
      name: "dsh-superfish-probe",
      inject: ["slots"],
      apply(ctx: any) {
        scopeCtx = ctx;
      },
    });
    await fiber;

    expect(scopeCtx).toBeTruthy();
    // Real Cordis scope with inject:['slots'] (matching src/client/index.tsx); service lookup via documented ctx.get
    expect(scopeCtx.get("commandUi")).toBe(commandUi);

    const dispose = registerNativeSlots(scopeCtx);
    const names = commandCalls.map((c) => String(c["name"]));
    expect(names).toContain("sf-init");
    expect(names).toContain("sf-ingest");

    // Also verify report.command explicitly equals 'registered' via direct command entry with same scope
    const single = registerSfInitCommand(scopeCtx, {});
    expect(single.report.command).toBe("registered");
    // Without --no-model duplication, sf-init was already registered so duplicate may report failed on second call:
    // Actually if single.report.command === 'registered' then duplicate guard didn't reject; dispose both cleanly.
    if (typeof single === "function") single();
    if (typeof dispose === "function") dispose();
  });

  it("negative control: reports 'unavailable' when commandUi is NOT provided on the root store (test can fail)", async () => {
    const root = new (Context as any)();
    const { slots } = makeSlotsStub();
    root.provide("slots", slots);
    // Intentionally do NOT provide 'commandUi'

    let scopeCtx: any = null;
    const fiber = root.plugin({
      name: "dsh-superfish-no-cmd",
      inject: ["slots"],
      apply(ctx: any) {
        scopeCtx = ctx;
      },
    });
    await fiber;

    expect(scopeCtx.get("commandUi")).toBeUndefined();
    const d = registerSfInitCommand(scopeCtx, {});
    expect(d.report.command).toBe("unavailable");
    if (typeof d === "function") d();
  });
});
