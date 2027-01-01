import { describe, expect, it } from "vitest";
import {
  listHostSessions,
  observeHostSessionText,
  type HostServices,
} from "../../src/app/onboarding/project-intake/host-bridge.ts";

function messageEvent(seq: number, text: string): Record<string, unknown> {
  return { seq, type: "assistant/message", data: { message: { content: [{ type: "text", text }] } } };
}

describe("P2-4 JSONL sessions supplement eventCount and never call unbounded handle.read", () => {
  it("listHostSessions never stats/observes/opens session logs to fill eventCount (zero session reads)", async () => {
    const statCalls: string[] = [];
    const observeCalls: string[] = [];
    let openCalls = 0;
    const services: HostServices = {
      workspaceRegistry: null,
      sessionController: null,
      sessionPersistence: {
        async list() {
          return [
            { header: { id: "s-meta", cwd: "C:/work/a" }, revision: "r1", eventCount: 73 },
            { header: { id: "s-unknown", cwd: "C:/work/b" }, revision: "r2" },
          ];
        },
        async stat(id: string) {
          statCalls.push(id);
          throw new Error("listHostSessions must not stat session logs");
        },
        async open() {
          openCalls += 1;
          throw new Error("listHostSessions must not open session handles");
        },
      },
      sessionQuery: {
        async listSessions() { return []; },
        async observeSession(id: string) {
          observeCalls.push(id);
          throw new Error("listHostSessions must not observe session leases");
        },
      },
      llm: null,
      agentDefaultModel: null,
    };
    const records = await listHostSessions(services, []);
    expect(records.map((r) => [r.id, r.eventCount])).toEqual([
      ["s-meta", 73],
      ["s-unknown", 0],
    ]);
    expect(statCalls).toEqual([]);
    expect(observeCalls).toEqual([]);
    expect(openCalls).toBe(0);
  });

  it("treats hints.eventCount=0 as unknown and reads bounded tail windows only", async () => {
    const events = Array.from({ length: 120 }, (_, seq) => messageEvent(seq, `零提示第 ${String(seq)} 条正文`));
    const reads: Array<{ offset?: number; length?: number }> = [];
    const services: HostServices = {
      workspaceRegistry: null,
      sessionController: null,
      sessionPersistence: {
        async open() {
          return {
            header: { id: "jsonl-120" },
            async read(offset?: number, length?: number) {
              reads.push({ ...(offset !== undefined ? { offset } : {}), ...(length !== undefined ? { length } : {}) });
              const start = offset ?? 0;
              const len = length ?? Number.MAX_SAFE_INTEGER;
              return { eventState: "shared", events: events.slice(start, start + len) };
            },
            async close() {},
          } as never;
        },
        async stat() {
          // Real JSONL `stat()` shape: no eventCount.
          return { header: { id: "jsonl-120" }, sizeBytes: 400_000 };
        },
      },
      sessionQuery: null,
      llm: null,
      agentDefaultModel: null,
    };
    const result = await observeHostSessionText(services, "jsonl-120", { eventCount: 0 });
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.every((r) => typeof r.length === "number" && r.length > 0 && r.length <= 80)).toBe(true);
    expect(reads.some((r) => r.length === 0)).toBe(false);
    expect(result.eventCount).toBe(120);
    expect(result.text).toContain("零提示第 119 条正文");
    expect(result.text).not.toContain("零提示第 0 条正文");

    // A genuinely empty log with eventCount=0 still resolves to zero through one bounded read.
    const emptyReads: Array<{ offset?: number; length?: number }> = [];
    const emptyServices: HostServices = {
      ...services,
      sessionPersistence: {
        async open() {
          return {
            header: { id: "jsonl-empty" },
            async read(offset?: number, length?: number) {
              emptyReads.push({ ...(offset !== undefined ? { offset } : {}), ...(length !== undefined ? { length } : {}) });
              return { eventState: "shared", events: [] };
            },
            async close() {},
          } as never;
        },
        stat: services.sessionPersistence!.stat,
      },
    };
    const empty = await observeHostSessionText(emptyServices, "jsonl-empty", { eventCount: 0 });
    expect(empty).toEqual({ eventCount: 0, text: "" });
    expect(emptyReads).toEqual([{ offset: 0, length: 80 }]);
  });

  it("uses bounded two-argument handle.read windows and finds the true tail when stat has no eventCount", async () => {
    const allEvents = Array.from({ length: 305 }, (_, seq) => messageEvent(seq, `第 ${String(seq)} 条正文`));
    const reads: Array<{ offset?: number; length?: number; argCount: number }> = [];
    const hostServices: HostServices = {
      workspaceRegistry: null,
      sessionController: null,
      sessionPersistence: {
        async open() {
          return {
            header: { id: "jsonl-305" },
            async read(offset?: number, length?: number) {
              reads.push({ ...(offset !== undefined ? { offset } : {}), ...(length !== undefined ? { length } : {}), argCount: arguments.length });
              const start = offset ?? 0;
              const len = length ?? Number.MAX_SAFE_INTEGER;
              return { eventState: "shared", events: allEvents.slice(start, start + len) };
            },
            async close() {},
          } as never;
        },
        async stat() {
          // Real JSONL `stat()` shape: sizeBytes/revision/header, no eventCount.
          return { header: { id: "jsonl-305" }, sizeBytes: 500_000 };
        },
      },
      sessionQuery: null,
      llm: null,
      agentDefaultModel: null,
    };
    const result = await observeHostSessionText(hostServices, "jsonl-305");
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.every((r) => r.argCount === 2 && r.offset !== undefined && r.length !== undefined && r.length <= 80)).toBe(true);
    expect(reads.at(-1)).toMatchObject({ offset: 225, length: 80 });
    expect(result.eventCount).toBe(305);
    expect(result.text).toContain("第 304 条正文");
    expect(result.text).toContain("第 281 条正文");
  });

  it("falls back to observation bounded readEvents when open rejects and stat has no eventCount", async () => {
    const events = Array.from({ length: 150 }, (_, seq) => messageEvent(seq, `尾部正文 ${String(seq)}`));
    const ranges: Array<[number, number]> = [];
    let disposed = 0;
    const disposeSymbol = (Symbol as unknown as { readonly dispose?: symbol }).dispose ?? Symbol.for("Symbol.dispose");
    const result = await observeHostSessionText({
      workspaceRegistry: null,
      sessionController: null,
      sessionPersistence: {
        async open() {
          throw new Error("open failed on JSONL");
        },
        async stat() { return { header: { id: "jsonl-150" }, sizeBytes: 1000 }; },
      },
      sessionQuery: {
        async observeSession() {
          return {
            persistedEventCount: 150,
            cursor: 149,
            data: {
              async readEvents(from?: number, to?: number) {
                const start = from ?? 0;
                const end = to ?? start + 80;
                ranges.push([start, end]);
                return events.slice(start, end);
              },
            },
            [disposeSymbol]: () => { disposed += 1; },
          } as never;
        },
      },
      llm: null,
      agentDefaultModel: null,
    }, "jsonl-150");
    expect(result.eventCount).toBe(150);
    expect(ranges).toEqual([[70, 150]]);
    expect(result.text).toContain("尾部正文 149");
    expect(disposed).toBe(1);
  });
});
