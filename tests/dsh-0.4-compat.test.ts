import { describe, expect, it } from "vitest";
import { extractDshLiveEvent } from "../src/app/adapters/dsh-adapter.ts";
import { CORPUS_LIVE_EVENT_TYPES, SESSION_EVENT_WHITELIST } from "../src/app/session-runtime.ts";
import { dshVersionSatisfies } from "../src/app/station-provisioner.ts";

const META = { sessionId: "session-04-compat", cwd: "D:\\work\\demo", title: "compat", inheritedEventCount: 0 };

describe("DSH 0.4.0-alpha.1 compatibility regressions", () => {
  it("station/avatar version gate accepts rc.4 and 0.4.0-alpha.1 only", () => {
    expect(dshVersionSatisfies("0.3.0-rc.4")).toBe(true);
    expect(dshVersionSatisfies("v0.4.0-alpha.1")).toBe(true);
    expect(dshVersionSatisfies("0.4.0-alpha.1")).toBe(true);
    expect(dshVersionSatisfies("0.4.0-alpha.2")).toBe(false);
    expect(dshVersionSatisfies("0.4.0")).toBe(false);
    expect(dshVersionSatisfies("0.3.0-rc.2")).toBe(false);
    expect(dshVersionSatisfies("0.3.0")).toBe(false);
    expect(dshVersionSatisfies("")).toBe(false);
  });

  it("environment/change is outside the live whitelist and ignored by the extractor", () => {
    expect(SESSION_EVENT_WHITELIST.has("environment/change")).toBe(false);
    expect(CORPUS_LIVE_EVENT_TYPES.has("environment/change")).toBe(false);
    const res = extractDshLiveEvent(META, { type: "environment/change", seq: 101, data: { id: "env-1" } });
    expect(res.segments).toEqual([]);
    expect(res.replacedRange).toBeNull();
    expect(res.skippedReason).toBe("ignored_event_type:environment/change");
  });

  it("compaction/summary with new optional 0.4 fields yields no corpus dialogue segments", () => {
    expect(CORPUS_LIVE_EVENT_TYPES.has("compaction/summary")).toBe(true);
    const res = extractDshLiveEvent(META, {
      type: "compaction/summary",
      seq: 102,
      data: {
        compactionId: "c-1",
        summary: "older conversation",
        omittedSeqs: [1, 2, 3],
        toolResultLimits: { maxChars: 1000 },
        requestId: "req-1",
        traceId: "trace-1",
        maxTokens: 4096,
      },
    });
    expect(res.segments).toEqual([]);
    expect(res.skippedReason).toBe("ignored_event_type:compaction/summary");
  });

  it("retainTail:false checkpoint with <recent-messages> is not ingested as human dialogue", () => {
    const res = extractDshLiveEvent(META, {
      type: "user/message",
      seq: 103,
      data: {
        role: "user",
        id: "m-checkpoint",
        source: { kind: "compact-checkpoint" },
        content: [
          {
            type: "text",
            text: "<compacted-summary>older summary</compacted-summary>\n<recent-messages>recent quoted messages</recent-messages>",
          },
        ],
      },
    });
    expect(res.segments).toEqual([]);
    expect(res.skippedReason).toBe("unsupported_user_source:compact-checkpoint");
  });
});
