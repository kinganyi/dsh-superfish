/**
 * Gate1 P1-1b: the trusted SuperFish homepage owner session keeps its ordinary proposal
 * confirm/ignore path after the paired-desktop write route is retired.
 *
 * - `POST /superfish/api/companion/save` (existing owner-gated route behind "核对并保存" →
 *   Journal "确认保存") still calls `CompanionStore.saveRecord` for memory/commitment/reflection.
 * - `POST /superfish/api/companion/proposal` is the owner-gated decision entry behind the
 *   homepage "忽略" button: the body names only `messageId` + `save|dismiss`; proposal text/kind/
 *   dueAt always come from the stored assistant message. Dismiss persists a durable tombstone
 *   (never deleting the message), excludes it from pending/snapshot, and blocks later saves.
 * - Pet principals, unauthenticated local callers and bare Bearer callers get 403 OWNER_REQUIRED
 *   with zero writes.
 */
import { afterEach, describe, expect, it } from "vitest";
import { HomeService } from "../src/app/home-service.ts";
import type { CompanionProposal } from "../src/domain/companion.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";

const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = {
    method,
    url,
    headers: { ...extraHeaders },
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) {
      result.headers[key.toLowerCase()] = String(value);
    },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try {
        result.body = JSON.parse(result.text);
      } catch {
        result.body = null;
      }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };

function fixture() {
  const db = openSqlite(":memory:");
  cleanups.push(() => db.close());
  const store = new CompanionStore(db);
  store.configure({ modelRef: "test/one", allowContext: true, quiet: true });
  let llmCalls = 0;
  const llm = {
    async *stream() {
      llmCalls += 1;
      yield { type: "text-delta", delta: JSON.stringify({ text: "模型不应被调用。" }) };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  const home = new HomeService(store, { engine: {} as never, llm: llm as never, agents: null, agentDefaultModel: null });
  const handler = createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    home,
    allowUnauthenticatedLocalOwner: false,
  } as never);
  return { store, home, handler, llmCalls: () => llmCalls };
}

function seedPending(store: CompanionStore, requestId: string, text: string, proposal: CompanionProposal) {
  return store.commitTurn({
    requestId,
    text,
    reply: { text: `建议：${proposal.text}`, model: "test/one", sources: [], proposal },
  });
}

describe("Homepage ordinary proposal confirm/ignore — owner-auth routes", () => {
  it("denies pet principal, bare Bearer and unauthenticated local callers with 403 OWNER_REQUIRED and zero writes", async () => {
    const f = fixture();
    const turn = seedPending(f.store, "deny-1", "记住：潮汐航标在海岸东侧", { kind: "memory", text: "潮汐航标在海岸东侧" });
    const messageId = turn.assistant.id;

    const attempts = [
      await invokePanel(f.handler, PET_PEER, "POST", "/superfish/api/companion/save", {
        kind: "memory", text: "潮汐航标在海岸东侧", messageId,
      }),
      await invokePanel(f.handler, PET_PEER, "POST", "/superfish/api/companion/proposal", { messageId, decision: "save" }),
      await invokePanel(f.handler, PET_PEER, "POST", "/superfish/api/companion/proposal", { messageId, decision: "dismiss" }),
      await invokePanel(f.handler, undefined, "POST", "/superfish/api/companion/proposal", { messageId, decision: "save" }, {
        authorization: "Bearer sf_pairing_or_pet_long_lived_token",
      }),
      await invokePanel(f.handler, undefined, "POST", "/superfish/api/companion/save", {
        kind: "memory", text: "潮汐航标在海岸东侧", messageId,
      }),
      await invokePanel(f.handler, PET_PEER, "GET", `/superfish/api/companion/messages?thread=${turn.thread.id}`),
    ];
    for (const response of attempts) {
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ ok: false, error: { code: "OWNER_REQUIRED" } });
    }
    expect(f.store.records()).toHaveLength(0);
    const stored = f.store.getMessage(messageId)!;
    expect(stored.proposal).toEqual({ kind: "memory", text: "潮汐航标在海岸东侧" });
    expect(stored.savedRecordId).toBeUndefined();
    expect(f.llmCalls()).toBe(0);
  });

  it("owner confirms memory/commitment, persists dismiss for reflection, and cannot save a dismissed proposal or dismiss a saved one", async () => {
    const f = fixture();
    const memory = seedPending(f.store, "ok-memory", "记住：潮汐航标在海岸东侧", { kind: "memory", text: "潮汐航标在海岸东侧" });
    const commitment = seedPending(f.store, "ok-commitment", "记住：明天九点检查潮汐表", {
      kind: "commitment", text: "明天九点检查潮汐表", dueAt: "2026-12-22T01:00:00.000Z",
    });
    const reflection = seedPending(f.store, "ok-reflection", "记一下：今天先确认结论", { kind: "reflection", text: "先确认结论，再补充依据" });

    // Existing homepage confirm button path: Conversation → Journal modal → owner-gated /companion/save.
    const savedMemory = await invokePanel(f.handler, OWNER_PEER, "POST", "/superfish/api/companion/save", {
      kind: "memory", text: "潮汐航标在海岸东侧", messageId: memory.assistant.id,
    });
    expect(savedMemory.status).toBe(200);
    expect(savedMemory.body).toMatchObject({
      ok: true,
      data: { kind: "memory", text: "潮汐航标在海岸东侧", messageId: memory.assistant.id, version: 1 },
    });
    expect(f.store.getMessage(memory.assistant.id)?.savedRecordId).toBe(savedMemory.body.data.id);
    expect(f.store.records()).toHaveLength(1);

    // Owner-gated /companion/proposal save reads stored commitment text/dueAt; spoofed body fields ignored.
    const savedCommitment = await invokePanel(f.handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: commitment.assistant.id, decision: "save", kind: "memory", text: "伪造内容不应保存", dueAt: "2030-01-01T00:00:00.000Z",
    });
    expect(savedCommitment.status).toBe(200);
    expect(savedCommitment.body).toMatchObject({
      ok: true,
      data: {
        decision: "saved",
        record: { kind: "commitment", text: "明天九点检查潮汐表", dueAt: "2026-12-22T01:00:00.000Z", messageId: commitment.assistant.id, version: 1 },
      },
    });
    const commitmentId = savedCommitment.body.data.record.id;
    expect(f.store.getMessage(commitment.assistant.id)?.savedRecordId).toBe(commitmentId);
    expect(f.store.records()).toHaveLength(2);
    const retry = await invokePanel(f.handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: commitment.assistant.id, decision: "save",
    });
    expect(retry.status).toBe(200);
    expect(retry.body.data).toEqual(savedCommitment.body.data);
    expect(f.store.records()).toHaveLength(2);

    // Homepage "忽略": owner-gated dismiss stores one tombstone and writes no record.
    const dismissed = await invokePanel(f.handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: reflection.assistant.id, decision: "dismiss",
    });
    expect(dismissed.status).toBe(200);
    expect(dismissed.body.data).toEqual({
      decision: "dismissed", messageId: reflection.assistant.id, dismissedAt: expect.any(String),
    });
    expect(f.store.records()).toHaveLength(2);
    const stillPending = f.store.getMessage(reflection.assistant.id)!;
    expect(stillPending.proposalDismissed).toBe(true);
    expect(stillPending.proposal).toEqual({ kind: "reflection", text: "先确认结论，再补充依据" });
    expect(stillPending.savedRecordId).toBeUndefined();
    expect(f.store.pendingProposals()).toEqual([]);

    const dismissedAgain = await invokePanel(f.handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: reflection.assistant.id, decision: "dismiss",
    });
    expect(dismissedAgain.status).toBe(200);
    expect(dismissedAgain.body.data).toEqual(dismissed.body.data);

    // After ignoring, neither proposal-save nor /companion/save with the messageId can bind a record.
    const laterSave = await invokePanel(f.handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: reflection.assistant.id, decision: "save",
    });
    expect(laterSave.status).toBe(409);
    expect(laterSave.body).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    const directSave = await invokePanel(f.handler, OWNER_PEER, "POST", "/superfish/api/companion/save", {
      kind: "reflection", text: "先确认结论，再补充依据", messageId: reflection.assistant.id,
    });
    expect(directSave.status).toBe(409);
    expect(directSave.body).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect(f.store.records()).toHaveLength(2);
    expect(f.store.getMessage(reflection.assistant.id)?.savedRecordId).toBeUndefined();

    // A saved proposal can no longer be dismissed.
    const conflict = await invokePanel(f.handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: commitment.assistant.id, decision: "dismiss",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    const missing = await invokePanel(f.handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: "cm_missing", decision: "save",
    });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    const invalid = await invokePanel(f.handler, OWNER_PEER, "POST", "/superfish/api/companion/proposal", {
      messageId: memory.assistant.id, decision: "write-anything",
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ ok: false, error: { code: "INVALID" } });
    expect(f.store.records()).toHaveLength(2);
    expect(f.llmCalls()).toBe(0);
  });
});
