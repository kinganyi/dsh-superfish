// @vitest-environment node
/**
 * Agent-Link mirror exclusion — synthetic host events only, in-memory SQLite only.
 *
 * Coverage:
 *  - persistent minimal evidence in the dedicated `sf_settings_kv` namespace (hashes only);
 *  - exact `(hostSessionId, turn, step)` matching against real 0.4.0-rc.1 `assistant/message`
 *    payloads (`data.turn`, `data.step`, nested `data.message.content`);
 *  - no false positives for manual identical text, retries/other turns, child/fork sessions,
 *    other host sessions, user messages, unknown/invalid coordinates or lookup failures;
 *  - live extraction keeps replace/compact, `dialogueSeqs`, `toolResultSeqs` and credential
 *    tracking unchanged; target-side `sf-agent-link-*` user messages stay self-referential;
 *  - fresh registry + fresh adapter read the persisted evidence after a simulated restart, and
 *    historical backfill excludes only the proven mirror until cleanup removes it.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  createAgentLinkMirror,
  type AgentLinkMirror,
  type AgentLinkMirrorQuery,
} from "../src/app/adapters/agent-link-mirror.ts";
import {
  DshBackfillAdapter,
  extractDshLiveEvent,
  type DshEventLike,
  type DshListedSessionLike,
  type DshSessionHeaderLike,
  type DshSessionMetaLike,
  type DshSessionPersistenceLike,
  type DshToolCallMemo,
} from "../src/app/adapters/dsh-adapter.ts";
import type { CorpusAdapterContext } from "../src/app/adapters/types.ts";
import type { CorpusSegmentInput } from "../src/domain/corpus-v3.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

const HOST_SESSION = "host-source-session-A";
const OTHER_SESSION = "host-source-session-B";
const CHILD_SESSION = "host-source-session-A-child";
const REQUEST_ID = "caller-request-0001";
const HUMAN_TEXT = "请检查这条直传回复是否会被重复采集";
const REPLY_TEXT = "这是一段与源端、目标端完全相同的回复正文。";
const TS = "2026-12-28T12:00:00.000Z";
const NS_PREFIX = "agent_link_mirror:";
const RECORD_PREFIX = `${NS_PREFIX}v1:assistant:`;

const dbs: SqlDatabase[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore cleanup errors
    }
  }
});

function newDb(withSettingsTable = true): SqlDatabase {
  const db = openSqlite(":memory:", { profile: "ephemeral" });
  dbs.push(db);
  if (withSettingsTable) {
    db.exec(`
      CREATE TABLE sf_settings_kv (
        key        TEXT PRIMARY KEY,
        value_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(value_json)),
        updated_at TEXT NOT NULL,
        updated_by TEXT NOT NULL DEFAULT 'system'
      );
    `);
    db.prepare(
      "INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?)",
    ).run("outcome_sampling", '{"enabled":true}', TS, "test");
    db.prepare(
      "INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?)",
    ).run("agent_link_mirror_extra", '{"keep":true}', TS, "test");
  }
  return db;
}

function mirrorRows(db: SqlDatabase): Array<Record<string, unknown>> {
  return db
    .prepare(
      "SELECT key, value_json, updated_at, updated_by FROM sf_settings_kv WHERE substr(key, 1, length(?)) = ?",
    )
    .all(NS_PREFIX, NS_PREFIX);
}

function mirrorRowCount(db: SqlDatabase): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM sf_settings_kv WHERE substr(key, 1, length(?)) = ?")
    .get(NS_PREFIX, NS_PREFIX);
  return Number(row?.n ?? 0);
}

function unrelatedSettings(db: SqlDatabase): Array<Record<string, unknown>> {
  return db
    .prepare(
      "SELECT key, value_json FROM sf_settings_kv WHERE key IN ('outcome_sampling', 'agent_link_mirror_extra') ORDER BY key",
    )
    .all();
}

function sourceUserEvent(seq: number, text = HUMAN_TEXT, rpcId = `ui-user-${String(seq)}`): DshEventLike {
  return {
    type: "user/message",
    seq,
    surfaceOp: { op: "append" },
    timestamp: TS,
    data: {
      id: `msg-user-${String(seq)}`,
      role: "user",
      source: { kind: "user", rpcId },
      content: [{ type: "text", text }],
    },
  };
}

/** Mirrors the real 0.4.0-rc.1 `assistant/message` append in agent.ts:580. */
function hostAssistantEvent(
  seq: number,
  turn: number,
  step: number,
  text = REPLY_TEXT,
  extraData: Record<string, unknown> = {},
): DshEventLike {
  return {
    type: "assistant/message",
    seq,
    surfaceOp: { op: "append" },
    timestamp: TS,
    data: {
      turn,
      step,
      message: {
        id: `msg-assistant-${String(seq)}`,
        role: "assistant",
        source: { provider: "synthetic-provider", model: "synthetic-model" },
        content: [{ type: "text", text }],
      },
      ...extraData,
    },
  };
}

function legacyAssistantEvent(seq: number, text = REPLY_TEXT): DshEventLike {
  return {
    type: "assistant/message",
    seq,
    surfaceOp: { op: "append" },
    timestamp: TS,
    data: {
      id: `msg-legacy-${String(seq)}`,
      content: [{ type: "text", text }],
    },
  };
}

function meta(sessionId = HOST_SESSION, extra: Partial<DshSessionMetaLike> = {}): DshSessionMetaLike {
  return { sessionId, origin: "main", inheritedEventCount: 0, ...extra };
}

function recordOne(
  db: SqlDatabase,
  overrides: Partial<{ hostSessionId: string; turn: number; step: number; requestId: string }> = {},
): AgentLinkMirror {
  const mirror = createAgentLinkMirror(db);
  expect(
    mirror.recordMirroredAssistant({
      hostSessionId: HOST_SESSION,
      turn: 1,
      step: 1,
      requestId: REQUEST_ID,
      ...overrides,
    }),
  ).toBe(true);
  return mirror;
}

interface SyntheticSession {
  readonly id: string;
  readonly events: readonly DshEventLike[];
  readonly header?: DshSessionHeaderLike;
}

function syntheticPersistence(sessions: readonly SyntheticSession[]): DshSessionPersistenceLike {
  const listed = (): readonly DshListedSessionLike[] =>
    sessions.map((session) => {
      const header: DshSessionHeaderLike = {
        id: session.id,
        cwd: "D:\\work\\demo",
        title: "合成会话（不含真实数据）",
        inheritedEventCount: 0,
        persistedEventCount: session.events.length,
        eventCount: session.events.length,
        createdAt: TS,
        updatedAt: TS,
        ...session.header,
      };
      return {
        id: session.id,
        header,
        revision: `rev-${session.id}`,
        persistedEventCount: session.events.length,
        filePath: `synthetic://${session.id}`,
      };
    });
  return {
    list: listed,
    open(sessionId: string) {
      const session = sessions.find((candidate) => candidate.id === sessionId);
      if (!session) return null;
      const header = listed().find((entry) => entry.id === sessionId)?.header ?? null;
      return {
        header,
        persistedEventCount: session.events.length,
        eventCount: session.events.length,
        async readEvents(startSeq: number, endSeq?: number): Promise<readonly DshEventLike[]> {
          const end = endSeq ?? session.events.length;
          return session.events.filter((event, index) => {
            const seq = typeof event.seq === "number" ? event.seq : index;
            return seq >= startSeq && seq < end;
          });
        },
        close() {
          // nothing to release in the synthetic handle
        },
      };
    },
  };
}

interface Captured {
  readonly batches: Array<{ readonly sessionId: string; readonly segments: readonly CorpusSegmentInput[] }>;
  readonly shadowed: Array<{ readonly sessionId: string; readonly locs: readonly string[] }>;
}

function newCaptured(): Captured {
  return { batches: [], shadowed: [] };
}

function syntheticContext(captured: Captured): CorpusAdapterContext {
  return {
    resolveProjectIdByCwd: () => null,
    isAnalystSession: () => false,
    isTombstoned: () => false,
    getWatermark: () => null,
    emitBatch: async (batch) => {
      const turns = "turns" in batch ? batch.turns : [batch];
      let count = 0;
      for (const turn of turns) {
        captured.batches.push({
          sessionId: turn.session.sessionId,
          segments: [...turn.segments],
        });
        count += turn.segments.length;
      }
      return {
        accepted: count,
        inserted: count,
        updated: 0,
        deduplicated: 0,
        redactedSegments: 0,
        tombstonedSkipped: 0,
        sessionsUpserted: count > 0 ? 1 : 0,
        errors: [],
      };
    },
    markSessionShadowed: async (_host, sessionId, locs) => {
      captured.shadowed.push({ sessionId, locs: [...locs] });
      return { updated: locs.length };
    },
    signal: new AbortController().signal,
    config: {
      includeReasoning: false,
      includeToolSummaries: true,
      maxAgeDays: null,
    },
  };
}

function capturedSegments(captured: Captured, sessionId: string): CorpusSegmentInput[] {
  return captured.batches
    .filter((batch) => batch.sessionId === sessionId)
    .flatMap((batch) => [...batch.segments]);
}

describe("AgentLinkMirror persistence", () => {
  it("stores one minimal evidence row in the dedicated namespace without body, titles or raw ids", () => {
    const db = newDb();
    const mirror = createAgentLinkMirror(db, { now: () => "2026-12-28T12:34:56.000Z" });
    const input = {
      hostSessionId: HOST_SESSION,
      turn: 1,
      step: 1,
      requestId: REQUEST_ID,
    };
    expect(mirror.recordMirroredAssistant(input)).toBe(true);
    expect(mirror.recordMirroredAssistant(input)).toBe(true); // idempotent at the exact position

    const evidence = mirrorRows(db);
    expect(evidence).toHaveLength(1);
    const row = evidence[0]!;
    const key = String(row.key);
    expect(key.startsWith(RECORD_PREFIX)).toBe(true);
    expect(key).not.toContain(HOST_SESSION);
    expect(key).not.toContain(REQUEST_ID);
    expect(String(row.value_json)).toBe('{"v":1,"kind":"assistant_mirror"}');
    expect(String(row.updated_at)).toBe("2026-12-28T12:34:56.000Z");
    expect(String(row.updated_by)).toBe("agent-link-mirror");
    const serialized = JSON.stringify(row);
    for (const forbidden of [HOST_SESSION, REQUEST_ID, HUMAN_TEXT, REPLY_TEXT, "合成会话"]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(unrelatedSettings(db)).toHaveLength(2);
    expect(mirror.isMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 1, step: 1 })).toBe(true);
    // A fresh port over the same DB is the restart lookup path.
    const restarted = createAgentLinkMirror(db);
    expect(restarted.isMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 1, step: 1 })).toBe(true);
    expect(restarted.isMirroredAssistant({ hostSessionId: OTHER_SESSION, turn: 1, step: 1 })).toBe(false);
    expect(restarted.isMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 1, step: 2 })).toBe(false);
    expect(restarted.isMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 2, step: 1 })).toBe(false);
  });

  it("rejects invalid coordinates/ids and fails open when sf_settings_kv is unavailable", () => {
    const db = newDb();
    const mirror = createAgentLinkMirror(db);
    const base = { hostSessionId: HOST_SESSION, turn: 1, step: 1, requestId: REQUEST_ID };
    const invalid: Array<Partial<typeof base>> = [
      { hostSessionId: "" },
      { hostSessionId: "   " },
      { requestId: "" },
      { requestId: "  " },
      { turn: 0 },
      { step: 0 },
      { turn: -1 },
      { step: -1 },
      { turn: 1.5 },
      { step: 1.5 },
      { turn: Number.NaN },
      { step: Number.POSITIVE_INFINITY },
      { turn: "1" as unknown as number },
      { step: "1" as unknown as number },
    ];
    for (const patch of invalid) {
      expect(mirror.recordMirroredAssistant({ ...base, ...patch })).toBe(false);
    }
    expect(mirrorRowCount(db)).toBe(0);

    expect(mirror.recordMirroredAssistant(base)).toBe(true);
    for (const bad of [
      { hostSessionId: "", turn: 1, step: 1 },
      { hostSessionId: "   ", turn: 1, step: 1 },
      { hostSessionId: HOST_SESSION, turn: 0, step: 1 },
      { hostSessionId: HOST_SESSION, turn: 1, step: 0 },
      { hostSessionId: HOST_SESSION, turn: -1, step: 1 },
      { hostSessionId: HOST_SESSION, turn: 1, step: 1.5 },
      { hostSessionId: HOST_SESSION, turn: 1, step: Number.NaN },
    ]) {
      expect(mirror.isMirroredAssistant(bad)).toBe(false);
    }

    const bare = newDb(false); // no sf_settings_kv at all
    const unavailable = createAgentLinkMirror(bare);
    expect(unavailable.recordMirroredAssistant(base)).toBe(false);
    expect(unavailable.isMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 1, step: 1 })).toBe(
      false,
    );
    expect(unavailable.clearMirroredAssistants()).toBe(0);
    expect(unavailable.clearMirroredAssistants({ hostSessionId: HOST_SESSION })).toBe(0);
  });

  it("clears only the mirror namespace by host session, request or both, preserving other settings", () => {
    const db = newDb();
    const mirror = createAgentLinkMirror(db);
    expect(mirror.recordMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 1, step: 1, requestId: "req-A" })).toBe(true);
    expect(mirror.recordMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 2, step: 1, requestId: "req-B" })).toBe(true);
    expect(mirror.recordMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 3, step: 1, requestId: "req-A" })).toBe(true);
    expect(mirror.recordMirroredAssistant({ hostSessionId: OTHER_SESSION, turn: 1, step: 1, requestId: "req-A" })).toBe(true);
    expect(mirrorRowCount(db)).toBe(4);

    expect(mirror.clearMirroredAssistants({ requestId: "req-A" })).toBe(3);
    expect(mirrorRowCount(db)).toBe(1);
    expect(mirror.isMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 2, step: 1 })).toBe(true);
    expect(mirror.isMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 1, step: 1 })).toBe(false);
    expect(mirror.isMirroredAssistant({ hostSessionId: OTHER_SESSION, turn: 1, step: 1 })).toBe(false);
    expect(unrelatedSettings(db)).toHaveLength(2);

    expect(mirror.recordMirroredAssistant({ hostSessionId: OTHER_SESSION, turn: 2, step: 1, requestId: "req-B" })).toBe(true);
    expect(mirror.clearMirroredAssistants({ hostSessionId: HOST_SESSION, requestId: "req-B" })).toBe(1);
    expect(mirror.isMirroredAssistant({ hostSessionId: OTHER_SESSION, turn: 2, step: 1 })).toBe(true);
    expect(mirror.isMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 2, step: 1 })).toBe(false);

    expect(mirror.clearMirroredAssistants({})).toBe(0);
    expect(mirror.clearMirroredAssistants({ hostSessionId: "" })).toBe(0);
    expect(mirror.clearMirroredAssistants({ requestId: "   " })).toBe(0);
    expect(mirrorRowCount(db)).toBe(1);

    expect(mirror.clearMirroredAssistants({ hostSessionId: OTHER_SESSION })).toBe(1);
    expect(mirrorRowCount(db)).toBe(0);
    expect(unrelatedSettings(db)).toHaveLength(2);

    // Repopulate, then the unfiltered clear removes only `agent_link_mirror:` rows.
    expect(mirror.recordMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 4, step: 2, requestId: "req-C" })).toBe(true);
    expect(mirror.clearMirroredAssistants()).toBe(1);
    expect(mirrorRowCount(db)).toBe(0);
    const remaining = db
      .prepare("SELECT key, value_json FROM sf_settings_kv ORDER BY key")
      .all();
    expect(remaining).toEqual([
      { key: "agent_link_mirror_extra", value_json: '{"keep":true}' },
      { key: "outcome_sampling", value_json: '{"enabled":true}' },
    ]);
  });
});

describe("extractDshLiveEvent mirror filtering", () => {
  it("skips only the exact proven real-host assistant mirror; manual identical text and retries stay", () => {
    const db = newDb();
    const mirror = recordOne(db);
    const sourceMeta = meta();
    const mirrorEvent = hostAssistantEvent(1, 1, 1, REPLY_TEXT);

    // Baseline normal extraction of a real 0.4.0-rc.1 nested message.
    const control = extractDshLiveEvent(sourceMeta, mirrorEvent);
    expect(control.skippedReason).toBeNull();
    expect(control.segments).toHaveLength(1);
    expect(control.segments[0]).toMatchObject({
      role: "assistant",
      text: REPLY_TEXT,
      recordKind: "dialogue",
      turn: 1,
      step: 1,
    });

    const dialogueSeqs = new Set<number>();
    const toolResultSeqs = new Set<number>();
    const filtered = extractDshLiveEvent(sourceMeta, mirrorEvent, {
      agentLinkMirror: mirror,
      dialogueSeqs,
      toolResultSeqs,
    });
    expect(filtered.skippedReason).toBe("agent_link_mirrored_assistant");
    expect(filtered.segments).toEqual([]);
    expect(filtered.shadowLocs).toEqual([]);
    expect(filtered.replacedRange).toBeNull();
    expect(filtered.titleUpdate).toBeNull();
    expect(filtered.cwdUpdate).toBeNull();
    expect(dialogueSeqs.size).toBe(0);
    expect(toolResultSeqs.size).toBe(0);

    // Same session, same identical text, other step / other turn (retry of another message).
    expect(
      extractDshLiveEvent(sourceMeta, hostAssistantEvent(2, 1, 2, REPLY_TEXT), {
        agentLinkMirror: mirror,
      }).segments,
    ).toHaveLength(1);
    expect(
      extractDshLiveEvent(sourceMeta, hostAssistantEvent(3, 2, 1, REPLY_TEXT), {
        agentLinkMirror: mirror,
      }).segments,
    ).toHaveLength(1);

    // Human user message with exactly the mirrored reply text, and normal user input.
    const sameTextUser = extractDshLiveEvent(sourceMeta, sourceUserEvent(4, REPLY_TEXT), {
      agentLinkMirror: mirror,
    });
    expect(sameTextUser.skippedReason).toBeNull();
    expect(sameTextUser.segments).toHaveLength(1);
    expect(sameTextUser.segments[0]).toMatchObject({ role: "user", text: REPLY_TEXT });
    expect(
      extractDshLiveEvent(sourceMeta, sourceUserEvent(5, HUMAN_TEXT), { agentLinkMirror: mirror })
        .segments,
    ).toHaveLength(1);

    // Child/fork and unrelated source session at the identical turn/step/text are never filtered.
    const childMeta = meta(CHILD_SESSION, { parentSession: HOST_SESSION, delegationDepth: 1 });
    const child = extractDshLiveEvent(childMeta, hostAssistantEvent(1, 1, 1, REPLY_TEXT), {
      agentLinkMirror: mirror,
    });
    expect(child.skippedReason).toBeNull();
    expect(child.segments).toHaveLength(1);
    const other = extractDshLiveEvent(meta(OTHER_SESSION), hostAssistantEvent(1, 1, 1, REPLY_TEXT), {
      agentLinkMirror: mirror,
    });
    expect(other.segments).toHaveLength(1);

    // Legacy assistant payloads without data.turn/step are unknown sources and stay normal.
    const legacy = extractDshLiveEvent(sourceMeta, legacyAssistantEvent(6), {
      agentLinkMirror: mirror,
    });
    expect(legacy.skippedReason).toBeNull();
    expect(legacy.segments).toHaveLength(1);
    expect(legacy.segments[0]!.text).toBe(REPLY_TEXT);
  });

  it("requires real data.turn/data.step positive integers and fails open on unknown or throwing lookups", () => {
    const db = newDb();
    const mirror = recordOne(db);
    const sourceMeta = meta();
    const content = {
      message: { role: "assistant", content: [{ type: "text", text: REPLY_TEXT }] },
    };
    const topLevelOnly: DshEventLike = {
      type: "assistant/message",
      seq: 10,
      surfaceOp: { op: "append" },
      turn: 1,
      step: 1,
      timestamp: TS,
      data: content,
    };
    const topOnlyResult = extractDshLiveEvent(sourceMeta, topLevelOnly, { agentLinkMirror: mirror });
    expect(topOnlyResult.skippedReason).toBeNull();
    expect(topOnlyResult.segments).toHaveLength(1);

    const conflicting: DshEventLike = {
      ...topLevelOnly,
      seq: 11,
      data: { ...content, turn: 2, step: 1 },
    };
    expect(
      extractDshLiveEvent(sourceMeta, conflicting, { agentLinkMirror: mirror }).segments,
    ).toHaveLength(1);

    const badCoordinates: Array<[unknown, unknown]> = [
      [0, 1],
      [1, 0],
      [-1, 1],
      [1, -1],
      [1.5, 1],
      [1, 1.5],
      ["1", 1],
      [Number.NaN, 1],
      [1, Number.POSITIVE_INFINITY],
    ];
    badCoordinates.forEach(([turn, step], index) => {
      const event: DshEventLike = {
        ...topLevelOnly,
        seq: 20 + index,
        data: { ...content, turn, step },
      };
      const result = extractDshLiveEvent(sourceMeta, event, { agentLinkMirror: mirror });
      expect(result.segments).toHaveLength(1);
    });

    const throwing: AgentLinkMirrorQuery = {
      isMirroredAssistant() {
        throw new Error("lookup unavailable");
      },
    };
    const failedOpen = extractDshLiveEvent(sourceMeta, hostAssistantEvent(40, 1, 1), {
      agentLinkMirror: throwing,
    });
    expect(failedOpen.skippedReason).toBeNull();
    expect(failedOpen.segments).toHaveLength(1);
    expect(
      extractDshLiveEvent(sourceMeta, hostAssistantEvent(41, 1, 1), { agentLinkMirror: null })
        .segments,
    ).toHaveLength(1);
  });

  it("preserves replace/compact, credential/tool-result and target self-referential semantics", () => {
    const db = newDb();
    const mirror = recordOne(db);
    const sourceMeta = meta();

    const replaceEvent: DshEventLike = {
      type: "compaction/summary",
      seq: 9,
      surfaceOp: { op: "replace", startSeq: 1, endSeq: 3 },
      timestamp: TS,
      data: {},
    };
    const withMirror = extractDshLiveEvent(sourceMeta, replaceEvent, {
      agentLinkMirror: mirror,
      toolResultSeqs: new Set([2]),
      dialogueSeqs: new Set([1]),
    });
    const withoutMirror = extractDshLiveEvent(sourceMeta, replaceEvent, {
      toolResultSeqs: new Set([2]),
      dialogueSeqs: new Set([1]),
    });
    expect(withMirror).toEqual(withoutMirror);
    expect(withMirror.skippedReason).toBe("surface_replace");
    expect(withMirror.replacedRange).toEqual({ startSeq: 1, endSeq: 3 });
    expect(withMirror.shadowLocs).toEqual(["seq=2"]);

    const replaceOnMirrorPosition: DshEventLike = {
      type: "assistant/message",
      seq: 10,
      surfaceOp: { op: "replace", startSeq: 1, endSeq: 2 },
      timestamp: TS,
      data: {
        turn: 1,
        step: 1,
        message: { role: "assistant", content: [{ type: "text", text: REPLY_TEXT }] },
      },
    };
    const replaced = extractDshLiveEvent(sourceMeta, replaceOnMirrorPosition, {
      agentLinkMirror: mirror,
    });
    expect(replaced.skippedReason).toBe("surface_replace");
    expect(replaced.segments).toEqual([]);
    expect(replaced.replacedRange).toEqual({ startSeq: 1, endSeq: 2 });

    const toolCallCache = new Map<string, DshToolCallMemo>();
    const call = extractDshLiveEvent(
      sourceMeta,
      {
        type: "tool/call",
        seq: 11,
        surfaceOp: { op: "append" },
        timestamp: TS,
        data: { callId: "call-cred", name: "superfish_project_resource", arguments: "{}" },
      },
      { agentLinkMirror: mirror, toolCallCache },
    );
    expect(call.skippedReason).toBe("tool_call_memo");
    const skippedMirror = extractDshLiveEvent(
      sourceMeta,
      hostAssistantEvent(12, 1, 1, REPLY_TEXT),
      { agentLinkMirror: mirror, toolCallCache },
    );
    expect(skippedMirror.skippedReason).toBe("agent_link_mirrored_assistant");
    const resultSeqs = new Set<number>();
    const credentialResult = extractDshLiveEvent(
      sourceMeta,
      {
        type: "tool/result",
        seq: 13,
        surfaceOp: { op: "append" },
        timestamp: TS,
        data: { callId: "call-cred", output: "secret material" },
      },
      {
        agentLinkMirror: mirror,
        toolCallCache,
        toolResultSeqs: resultSeqs,
        dialogueSeqs: new Set<number>(),
      },
    );
    expect(credentialResult.skippedReason).toBe("private_library_tool");
    expect(credentialResult.segments).toEqual([]);
    expect(resultSeqs.has(13)).toBe(true);

    // Target-side relay user messages are already self-referential by rpcId; manual target input stays.
    const relayUser = sourceUserEvent(14, REPLY_TEXT, `sf-agent-link-${REQUEST_ID}`);
    const relayUserResult = extractDshLiveEvent(sourceMeta, relayUser, { agentLinkMirror: mirror });
    expect(relayUserResult.skippedReason).toBe("self_referential_message");
    expect(relayUserResult.segments).toEqual([]);
    const manualTarget = extractDshLiveEvent(
      sourceMeta,
      sourceUserEvent(15, HUMAN_TEXT, "ui-target-manual-1"),
      { agentLinkMirror: mirror },
    );
    expect(manualTarget.skippedReason).toBeNull();
    expect(manualTarget.segments).toHaveLength(1);

    const bracketed = extractDshLiveEvent(
      sourceMeta,
      sourceUserEvent(16, "[SuperFish 委托续做] 合成样例"),
      { agentLinkMirror: mirror },
    );
    expect(bracketed.skippedReason).toBe("self_referential_message");

    const title = extractDshLiveEvent(
      sourceMeta,
      { type: "session/title", seq: 17, timestamp: TS, data: { title: "合成标题" } },
      { agentLinkMirror: mirror },
    );
    expect(title.titleUpdate).toBe("合成标题");
    expect(title.segments).toEqual([]);
    const cwd = extractDshLiveEvent(
      sourceMeta,
      { type: "workspace-root/change", seq: 18, timestamp: TS, data: { cwd: "D:\\work\\next" } },
      { agentLinkMirror: mirror },
    );
    expect(cwd.cwdUpdate).toBe("D:\\work\\next");
  });

  it("records again after cleanup and captures the same real event normally", () => {
    const db = newDb();
    const mirror = recordOne(db);
    const sourceMeta = meta();
    const event = hostAssistantEvent(1, 1, 1, REPLY_TEXT);
    expect(extractDshLiveEvent(sourceMeta, event, { agentLinkMirror: mirror }).segments).toEqual([]);
    expect(mirror.clearMirroredAssistants({ hostSessionId: HOST_SESSION })).toBe(1);
    const afterClear = extractDshLiveEvent(sourceMeta, event, { agentLinkMirror: mirror });
    expect(afterClear.skippedReason).toBeNull();
    expect(afterClear.segments).toHaveLength(1);
    expect(afterClear.segments[0]!.text).toBe(REPLY_TEXT);
  });
});

describe("DshBackfillAdapter mirror filtering", () => {
  it("fresh registry + fresh adapter skip only the proven mirror in restart backfill; control run keeps it", async () => {
    const db = newDb();
    const first = recordOne(db);
    expect(first.isMirroredAssistant({ hostSessionId: HOST_SESSION, turn: 1, step: 1 })).toBe(true);

    const sessions: SyntheticSession[] = [
      {
        id: HOST_SESSION,
        events: [
          sourceUserEvent(0, HUMAN_TEXT),
          hostAssistantEvent(1, 1, 1, REPLY_TEXT), // proven mirror
          hostAssistantEvent(2, 1, 2, REPLY_TEXT), // same text, other step
          hostAssistantEvent(3, 2, 1, REPLY_TEXT), // retry of another message
          sourceUserEvent(4, REPLY_TEXT), // same text typed by the human
        ],
      },
      {
        id: CHILD_SESSION,
        header: { parentSession: HOST_SESSION, delegationDepth: 1, origin: "subagent" },
        events: [hostAssistantEvent(0, 1, 1, REPLY_TEXT)],
      },
      {
        id: OTHER_SESSION,
        events: [hostAssistantEvent(0, 1, 1, REPLY_TEXT)],
      },
    ];
    const persistence = syntheticPersistence(sessions);

    // Simulated restart: brand-new registry and adapter; only the DB row proves the mirror.
    const restartedMirror = createAgentLinkMirror(db);
    const restartedAdapter = new DshBackfillAdapter({
      sessionPersistence: persistence,
      agentLinkMirror: restartedMirror,
    });
    const filteredCapture = newCaptured();
    const filteredScan = await restartedAdapter.scanIncremental(syntheticContext(filteredCapture));
    expect(filteredScan.warnings).toEqual([]);
    expect(filteredScan.filesScanned).toBe(3);
    expect(filteredScan.sessionsTouched).toBe(3);
    expect(filteredScan.segmentsEmitted).toBe(6);
    const hostSegments = capturedSegments(filteredCapture, HOST_SESSION);
    expect(hostSegments.map((segment) => segment.loc)).toEqual([
      "seq=0",
      "seq=2",
      "seq=3",
      "seq=4",
    ]);
    expect(hostSegments.some((segment) => segment.loc === "seq=1")).toBe(false);
    expect(hostSegments.map((segment) => segment.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "user",
    ]);
    expect(hostSegments.filter((segment) => segment.text === REPLY_TEXT)).toHaveLength(3);
    expect(capturedSegments(filteredCapture, CHILD_SESSION)).toHaveLength(1);
    expect(capturedSegments(filteredCapture, OTHER_SESSION)).toHaveLength(1);

    // Negative control: no mirror proof means the same session log keeps all five HOST segments.
    const controlAdapter = new DshBackfillAdapter({ sessionPersistence: persistence });
    const controlCapture = newCaptured();
    const controlScan = await controlAdapter.scanIncremental(syntheticContext(controlCapture));
    expect(controlScan.warnings).toEqual([]);
    expect(controlScan.segmentsEmitted).toBe(7);
    expect(capturedSegments(controlCapture, HOST_SESSION).map((segment) => segment.loc)).toEqual([
      "seq=0",
      "seq=1",
      "seq=2",
      "seq=3",
      "seq=4",
    ]);
  });

  it("stops filtering after persisted cleanup and stays normal when lookup fails", async () => {
    const db = newDb();
    const mirror = recordOne(db);
    const persistence = syntheticPersistence([
      {
        id: HOST_SESSION,
        events: [sourceUserEvent(0, HUMAN_TEXT), hostAssistantEvent(1, 1, 1, REPLY_TEXT)],
      },
    ]);

    expect(mirror.clearMirroredAssistants({ hostSessionId: HOST_SESSION })).toBe(1);
    const clearedMirror = createAgentLinkMirror(db);
    const afterClearCapture = newCaptured();
    const afterClearScan = await new DshBackfillAdapter({
      sessionPersistence: persistence,
      agentLinkMirror: clearedMirror,
    }).scanIncremental(syntheticContext(afterClearCapture));
    expect(afterClearScan.warnings).toEqual([]);
    expect(capturedSegments(afterClearCapture, HOST_SESSION).map((segment) => segment.loc)).toEqual([
      "seq=0",
      "seq=1",
    ]);

    // Re-record, then let the query throw: historical backfill must fail open, not drop dialogue.
    expect(
      clearedMirror.recordMirroredAssistant({
        hostSessionId: HOST_SESSION,
        turn: 1,
        step: 1,
        requestId: REQUEST_ID,
      }),
    ).toBe(true);
    const throwing: AgentLinkMirrorQuery = {
      isMirroredAssistant() {
        throw new Error("synthetic lookup failure");
      },
    };
    const failedOpenCapture = newCaptured();
    const failedOpenScan = await new DshBackfillAdapter({
      sessionPersistence: persistence,
      agentLinkMirror: throwing,
    }).scanIncremental(syntheticContext(failedOpenCapture));
    expect(failedOpenScan.warnings).toEqual([]);
    expect(capturedSegments(failedOpenCapture, HOST_SESSION).map((segment) => segment.loc)).toEqual([
      "seq=0",
      "seq=1",
    ]);
  });
});
