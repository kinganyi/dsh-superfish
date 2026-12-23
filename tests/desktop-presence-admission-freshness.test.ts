import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admissionStateLookupFromEngine,
  filterStaleAdmissionAttention,
  isStaleAdmissionAttention,
  projectPresenceFeed,
  type AdmissionAttentionState,
  type AdmissionAttentionStateLookup,
  type AdmissionAttentionStateReader,
  type PresenceFeed,
} from "../src/host/desktop-presence.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

type AttentionRow = NonNullable<PresenceFeed["attention"]>[number];

const NOW = Date.parse("2026-12-20T04:00:00.000Z");
const CREATED_AT = "2026-12-20T03:00:00.000Z";

function attention(
  attentionId: string,
  sourceKind: string,
  sourceId: string,
  overrides: Partial<AttentionRow> = {},
): AttentionRow {
  return {
    attentionId,
    kind: "ready",
    targetKind: "human",
    targetId: "owner",
    sourceKind,
    sourceId,
    projectId: null,
    priority: 90,
    status: "open",
    deliveryMode: "immediate",
    reason: "有一项记忆提案已经准备好，等你看一眼。",
    dedupKey: `ready:${attentionId}`,
    dedupCount: 1,
    topicKey: "scope:test",
    createdAt: CREATED_AT,
    dueAt: null,
    deliveredAt: null,
    ackedAt: null,
    expiresAt: null,
    digestId: null,
    ...overrides,
  };
}

function lookupOf(map: ReadonlyMap<string, AdmissionAttentionState>): AdmissionAttentionStateLookup {
  return (proposalId) => map.get(proposalId);
}

describe("isStaleAdmissionAttention", () => {
  it.each<[string, AdmissionAttentionState]>([
    ["rejected + decided", { status: "rejected", readyState: "decided" }],
    ["published + decided", { status: "published", readyState: "decided" }],
    ["admitted + decided", { status: "admitted", readyState: "decided" }],
    ["withdrawn + archived", { status: "withdrawn", readyState: "archived" }],
    ["archived ready_state alone", { status: "proposed", readyState: "archived" }],
    ["decided ready_state alone", { status: "proposed", readyState: "decided" }],
    ["terminal status with legacy ready_state", { status: "published", readyState: "ready" }],
  ])("drops terminal admission memories (%s)", (_label, state) => {
    const row = attention("att_terminal", "admission", "adm_terminal");
    expect(isStaleAdmissionAttention(row, () => state)).toBe(true);
    expect(filterStaleAdmissionAttention([row], () => state)).toEqual([]);
  });

  it.each<[string, AdmissionAttentionState | null | undefined]>([
    ["proposed + ready (awaiting confirmation)", { status: "proposed", readyState: "ready" }],
    ["proposed + brewing (not yet decided)", { status: "proposed", readyState: "brewing" }],
    ["unknown values", { status: "future-status", readyState: "future-state" }],
    ["empty state", {}],
    ["missing admission row", null],
    ["undefined lookup result", undefined],
  ])("keeps pending and unknown admissions (%s)", (_label, state) => {
    const row = attention("att_pending", "admission", "adm_pending");
    expect(isStaleAdmissionAttention(row, () => state)).toBe(false);
    expect(filterStaleAdmissionAttention([row], () => state)).toEqual([row]);
  });

  it("never consults or drops non-admission sources", () => {
    let calls = 0;
    const lookup: AdmissionAttentionStateLookup = () => {
      calls += 1;
      return { status: "rejected", readyState: "decided" };
    };
    const rows = [
      attention("att_kr", "key_result", "adm_like_id"),
      attention("att_other", "session", "adm_like_id"),
    ];
    expect(rows.some((row) => isStaleAdmissionAttention(row, lookup))).toBe(false);
    expect(filterStaleAdmissionAttention(rows, lookup)).toEqual(rows);
    expect(calls).toBe(0);
  });

  it("does not consult the lookup for an empty admission source id", () => {
    let calls = 0;
    const row = attention("att_empty", "admission", "");
    expect(isStaleAdmissionAttention(row, () => {
      calls += 1;
      return { status: "rejected", readyState: "decided" };
    })).toBe(false);
    expect(calls).toBe(0);
  });

  it("treats a throwing lookup as unknown and keeps the reminder", () => {
    const row = attention("att_throw", "admission", "adm_throw");
    const lookup: AdmissionAttentionStateLookup = () => {
      throw new Error("sqlite busy");
    };
    expect(isStaleAdmissionAttention(row, lookup)).toBe(false);
    expect(filterStaleAdmissionAttention([row], lookup)).toEqual([row]);
  });

  it("keeps reminders when the engine reader returns an error or throws", () => {
    const row = attention("att_reader", "admission", "adm_reader");
    const errorReader: AdmissionAttentionStateReader = {
      getAdmissionDecisionState: () => ({ ok: false }),
    };
    const throwingReader: AdmissionAttentionStateReader = {
      getAdmissionDecisionState: () => {
        throw new Error("db unavailable");
      },
    };
    expect(admissionStateLookupFromEngine(errorReader)("adm_reader")).toBeUndefined();
    expect(admissionStateLookupFromEngine(throwingReader)("adm_reader")).toBeUndefined();
    expect(isStaleAdmissionAttention(row, admissionStateLookupFromEngine(errorReader))).toBe(false);
    expect(isStaleAdmissionAttention(row, admissionStateLookupFromEngine(throwingReader))).toBe(false);
  });

  it("maps ok engine results (including null for a missing admission) through the adapter", () => {
    const states = new Map<string, AdmissionAttentionState>([
      ["adm_rejected", { status: "rejected", readyState: "decided" }],
      ["adm_ready", { status: "proposed", readyState: "ready" }],
    ]);
    const reader: AdmissionAttentionStateReader = {
      getAdmissionDecisionState: (proposalId) => ({ ok: true, data: states.get(proposalId) ?? null }),
    };
    const lookup = admissionStateLookupFromEngine(reader);
    expect(isStaleAdmissionAttention(attention("a1", "admission", "adm_rejected"), lookup)).toBe(true);
    expect(isStaleAdmissionAttention(attention("a2", "admission", "adm_ready"), lookup)).toBe(false);
    expect(isStaleAdmissionAttention(attention("a3", "admission", "adm_missing"), lookup)).toBe(false);
  });

  it("does not mutate the input array or its frozen rows", () => {
    const stale = attention("att_stale", "admission", "adm_stale");
    const pending = attention("att_pending", "admission", "adm_pending");
    const other = attention("att_other", "key_result", "kr_1");
    const rows = Object.freeze([Object.freeze(stale), Object.freeze(pending), Object.freeze(other)]) as readonly AttentionRow[];
    const before = JSON.stringify(rows);
    const lookup: AdmissionAttentionStateLookup = (id) => (
      id === "adm_stale" ? { status: "rejected", readyState: "decided" } : { status: "proposed", readyState: "ready" }
    );
    const filtered = filterStaleAdmissionAttention(rows, lookup);
    expect(filtered).not.toBe(rows);
    expect(filtered).toEqual([pending, other]);
    expect(filtered[0]).toBe(pending);
    expect(filtered[1]).toBe(other);
    expect(JSON.stringify(rows)).toBe(before);
    expect(rows).toHaveLength(3);
  });

  it("removes a 64-row stale admission cohort while keeping pending/non-admission reminders", () => {
    const states = new Map<string, AdmissionAttentionState>();
    const rows: AttentionRow[] = [];
    for (let i = 0; i < 64; i += 1) {
      const id = `adm_${i}`;
      rows.push(attention(`att_${i}`, "admission", id));
      states.set(id, i < 33
        ? { status: "rejected", readyState: "decided" }
        : { status: "published", readyState: "decided" });
    }
    rows.push(attention("att_pending_ready", "admission", "adm_pending_ready"));
    states.set("adm_pending_ready", { status: "proposed", readyState: "ready" });
    rows.push(attention("att_pending_brewing", "admission", "adm_pending_brewing"));
    states.set("adm_pending_brewing", { status: "proposed", readyState: "brewing" });
    rows.push(attention("att_kr", "key_result", "kr_1"));

    // Baseline: current projector would export all 64 stale rows.
    expect(projectPresenceFeed({ attention: rows }, NOW)).toHaveLength(67);
    const filtered = filterStaleAdmissionAttention(rows, lookupOf(states));
    expect(filtered).toHaveLength(3);
    expect(projectPresenceFeed({ attention: filtered }, NOW).map((item) => item.id).sort()).toEqual([
      "attention:att_kr",
      "attention:att_pending_brewing",
      "attention:att_pending_ready",
    ]);
  });
});

describe("Host admission state read via SuperfishEngine → SqliteStorage", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) {
      try {
        cleanups.pop()!();
      } catch {
        /* best effort */
      }
    }
  });

  function openTempHost(): { storage: SqliteStorage; engine: SuperfishEngine } {
    const dir = mkdtempSync(join(tmpdir(), "sf-admission-freshness-"));
    const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
    cleanups.push(() => storage.close());
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return { storage, engine: new SuperfishEngine(storage) };
  }

  function createAdmission(storage: SqliteStorage, index: number, state: { status: string; readyState: string }): string {
    const proposal = storage.createProposal({
      scopeId: `scope-freshness-${index}`,
      kind: "lesson",
      title: `陈旧提醒测试提案 ${index}`,
      body: `仅用于临时测试库的 admission 状态核验 ${index}。`,
      proposedBy: "bot:test-freshness",
      autoPreflight: false,
    });
    storage.memoryDb
      .prepare("UPDATE mem_admissions SET status = ?, ready_state = ? WHERE proposal_id = ?")
      .run(state.status, state.readyState, proposal.proposalId);
    return proposal.proposalId;
  }

  it("drops terminal rows, keeps pending/missing rows, and leaves sf_attention + mem_admissions untouched", () => {
    const { storage, engine } = openTempHost();
    const cases: Array<{ label: string; state: { status: string; readyState: string }; stale: boolean }> = [
      { label: "rejected-decided", state: { status: "rejected", readyState: "decided" }, stale: true },
      { label: "published-decided", state: { status: "published", readyState: "decided" }, stale: true },
      { label: "admitted-decided", state: { status: "admitted", readyState: "decided" }, stale: true },
      { label: "withdrawn-archived", state: { status: "withdrawn", readyState: "archived" }, stale: true },
      { label: "proposed-ready", state: { status: "proposed", readyState: "ready" }, stale: false },
      { label: "proposed-brewing", state: { status: "proposed", readyState: "brewing" }, stale: false },
    ];
    const ids = cases.map((item, index) => createAdmission(storage, index, item.state));
    for (const [index, item] of cases.entries()) {
      storage.enqueueAttention({
        kind: "ready",
        targetKind: "human",
        targetId: "owner",
        sourceKind: "admission",
        sourceId: ids[index]!,
        priority: 90,
        deliveryMode: "immediate",
        reason: `提醒：${item.label}`,
        dedupKey: `ready:${ids[index]!}`,
        topicKey: `scope:freshness-${index}`,
      });
    }
    // Missing authoritative row: conservative keep.
    storage.enqueueAttention({
      kind: "ready",
      targetKind: "human",
      targetId: "owner",
      sourceKind: "admission",
      sourceId: "adm_missing_from_mem_admissions",
      priority: 90,
      deliveryMode: "immediate",
      reason: "提醒：无关联 admission 记录",
      dedupKey: "ready:adm_missing",
      topicKey: "scope:missing",
    });
    // Non-admission source: never touched.
    storage.enqueueAttention({
      kind: "review",
      targetKind: "human",
      targetId: "owner",
      sourceKind: "key_result",
      sourceId: ids[0]!,
      priority: 90,
      deliveryMode: "immediate",
      reason: "提醒：关键成果待验收",
      dedupKey: "kr:1",
      topicKey: "kr:1",
    });

    const listed = engine.listAttentionItems({ limit: 200 });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.data).toHaveLength(8);

    // Read-only state query returns exact authoritative columns (and null for a missing row).
    const firstState = engine.getAdmissionDecisionState(ids[0]!);
    expect(firstState.ok).toBe(true);
    if (firstState.ok) expect(firstState.data).toEqual({ status: "rejected", readyState: "decided" });
    const missingState = engine.getAdmissionDecisionState("adm_missing_from_mem_admissions");
    expect(missingState.ok).toBe(true);
    if (missingState.ok) expect(missingState.data).toBeNull();

    const lookup = admissionStateLookupFromEngine(engine);
    const filtered = filterStaleAdmissionAttention(listed.data, lookup);
    expect(filtered.map((row) => row.sourceKind === "admission"
      ? (ids.includes(row.sourceId) ? row.reason : row.sourceId)
      : row.reason).sort()).toEqual([
      "adm_missing_from_mem_admissions",
      "提醒：proposed-brewing",
      "提醒：proposed-ready",
      "提醒：关键成果待验收",
    ]);

    const projected = projectPresenceFeed({ attention: filtered, commitments: [], sessionAlerts: [] }, NOW);
    expect(projected.map((item) => item.summary).sort()).toEqual([
      "提醒：proposed-brewing",
      "提醒：proposed-ready",
      "提醒：关键成果待验收",
      "提醒：无关联 admission 记录",
    ]);

    // Export projection only: authoritative attention rows still exist and are unchanged.
    expect(storage.listAttentionItems({ limit: 200 })).toHaveLength(8);
    expect(storage.listAttentionItems({ limit: 200 }).every((row) => row.status === "open")).toBe(true);
    // No UPDATE touched mem_admissions either (status/ready_state still exactly what the fixture set).
    for (const [index, item] of cases.entries()) {
      expect(storage.getAdmissionDecisionState(ids[index]!)).toEqual(item.state);
    }

    // Closed/unavailable storage fails closed for filtering (keeps rows, never fabricates terminal).
    storage.close();
    const unavailable = engine.getAdmissionDecisionState(ids[0]!);
    expect(unavailable.ok).toBe(false);
    expect(isStaleAdmissionAttention(listed.data[0]!, admissionStateLookupFromEngine(engine))).toBe(false);
  });
});
