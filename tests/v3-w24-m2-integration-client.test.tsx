// @vitest-environment jsdom
/**
 * W24 M2 client entry integration:
 *  - `apply(ctx)` actually mounts registerNativeSlots (via ctx.effect disposer) and
 *    registerSyncChannel (its own ctx.effect registration);
 *  - the SyncChannel default URL is exactly the path the host w24-sync route answers;
 *  - a sync event invalidates the real N3 tag cache through the default cache bridge.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { apply } from "../src/client/index.tsx";
import { createSyncChannel, registerSyncChannel, resetSyncChannelForTests } from "../src/client/sync/index.ts";
import {
  clearSuperfishTagCache,
  isSuperfishTaggedCacheFresh,
  superfishTagVersion,
  writeSuperfishTaggedCache,
} from "../src/client/cache.ts";

async function waitUntil(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(() => {
  resetSyncChannelForTests();
  clearSuperfishTagCache();
  vi.restoreAllMocks();
});

describe("W24 M2 · apply(ctx) mounts native slots and sync channel", () => {
  it("registers the W2-D native slots through ctx.effect and returns a disposer", () => {
    const injected: string[] = [];
    const registered: Array<Record<string, unknown>> = [];
    let disposed = 0;
    const slots = {
      inject(slot: string, factory: () => unknown) {
        injected.push(slot);
        const result = factory();
        return typeof result === "function" ? result : () => { disposed += 1; };
      },
      register(options: Record<string, unknown>) {
        registered.push(options);
        return () => { disposed += 1; };
      },
    };
    const effects: Array<{ label?: string; cb: () => unknown }> = [];
    const ctx = {
      slots,
      get: () => undefined,
      effect: (cb: () => unknown, label?: string) => { effects.push({ label, cb }); },
    };
    apply(ctx as never);

    const nativeEffect = effects.find((e) => e.label === "dsh-superfish: native slots");
    expect(nativeEffect).toBeTruthy();
    const disposeNative = nativeEffect!.cb();
    expect(typeof disposeNative).toBe("function");
    const ids = registered.map((o) => o.id);
    expect(ids).not.toContain("superfish-session-context-card");
    expect(ids).not.toContain("superfish-context");
    expect(ids).toContain("superfish-selection-forward");
    expect(ids).toContain("superfish-forward-assistant-message");
    expect(ids).toContain("superfish-forward-user-message");
    expect(ids).toContain("superfish-artifact-actions");
    expect(ids).toContain("superfish-changed-file-actions");

    const syncEffect = effects.find((e) => e.label === "dsh-superfish: sync channel");
    expect(syncEffect).toBeTruthy();
    (disposeNative as () => void)();
    expect(disposed).toBeGreaterThan(0);
  });
});

describe("W24 M2 · SyncChannel URL matches the host route and bridge invalidates real N3 tags", () => {
  it("the default SyncChannel request URL is /superfish/api/sync/events?cursor=<n>&waitMs=<n>", async () => {
    const urls: string[] = [];
    const channel = createSyncChannel({
      fetchImpl: (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return Response.json({ ok: true, data: { cursor: 0, events: [] } });
      }) as unknown as typeof fetch,
      defaultWaitMs: 7,
      pollGapMs: 1000,
      pollGapThresholdMs: 100000,
      requestTimeoutExtraMs: 50,
      onLog: () => {},
    });
    channel.start();
    await waitUntil(() => urls.length > 0);
    channel.stop();
    expect(urls[0]).toBe("/superfish/api/sync/events?cursor=0&waitMs=0");
  });

  it("a project.changed sync event from registerSyncChannel invalidates the real projects tag cache", async () => {
    clearSuperfishTagCache();
    writeSuperfishTaggedCache("m2-int:projects-cache", { items: ["p1"] }, ["projects"], 60_000);
    expect(isSuperfishTaggedCacheFresh("m2-int:projects-cache")).toBe(true);
    const versionBefore = superfishTagVersion("projects");

    let fetchCount = 0;
    const fetchImpl = vi.fn(async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return Response.json({ ok: true, data: { cursor: 1, events: [] } });
      }
      if (fetchCount === 2) {
        return Response.json({
          ok: true,
          data: { cursor: 1, events: [{ seq: 1, topic: "project.changed", at: "2026-12-27T00:00:00.000Z" }] },
        });
      }
      return Response.json({ ok: true, data: { cursor: 1, events: [] } });
    });
    let disposeEffect: (() => void) | undefined;
    const ctx = { effect: (cb: () => (() => void) | void) => { disposeEffect = cb() as (() => void); } };
    registerSyncChannel(ctx, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      defaultWaitMs: 5,
      pollGapMs: 1,
      pollGapThresholdMs: 1,
      requestTimeoutExtraMs: 50,
      onLog: () => {},
    });

    await waitUntil(() => !isSuperfishTaggedCacheFresh("m2-int:projects-cache"));
    expect(superfishTagVersion("projects")).toBeGreaterThan(versionBefore);
    expect(disposeEffect).toBeTypeOf("function");
    disposeEffect!();
    expect(vi.mocked(fetchImpl).mock.calls.length).toBeGreaterThan(0);
  });
});
