/**
 * Gate1 P1-1b: the paired-desktop proposal write path is retired.
 *
 * - `DesktopPresenceExporter` answers every `/v1/chat/proposal` method/credential with 410
 *   `DESKTOP_PROPOSAL_WRITE_RETIRED` before auth, without reading the body, invoking a legacy
 *   `decideProposal` callback, or touching the CompanionStore.
 * - The stored proposal stays pending (`savedRecordId` unset, zero records) while `/v1/chat`
 *   continues to return the same read-only proposal prompt and `/v1/carrier/*` stays 404.
 * - `decideDesktopProposal` remains a trusted in-process pure helper and keeps its save/dismiss
 *   semantics; it is never invoked by the HTTP surface.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeService } from "../src/app/home-service.ts";
import { CompanionError } from "../src/domain/companion.ts";
import {
  DesktopPresenceExporter,
  type DesktopChatRequest,
  type DesktopPresenceExportOptions,
} from "../src/host/desktop-presence.ts";
import { decideDesktopProposal } from "../src/host/desktop-proposal.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function memoryStore(tag = "proposal"): CompanionStore {
  const db = openSqlite(":memory:");
  cleanups.push(() => db.close());
  const dir = mkdtempSync(join(tmpdir(), `sf-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return new CompanionStore(db);
}

function seedPending(
  store: CompanionStore,
  proposal: Record<string, unknown>,
  requestId: string,
  text = "记住：潮汐航标在海岸东侧",
) {
  return store.commitTurn({
    requestId,
    text,
    reply: {
      text: "东岸的潮汐航标，等你确认后我会记住。",
      model: "test/one",
      sources: [],
      proposal: proposal as never,
    },
  });
}

describe("DesktopPresenceExporter — retired /v1/chat/proposal", () => {
  it("answers 410 before auth for valid/missing/wrong Bearer and malformed bodies, without reading the body, calling home or writing the store", async () => {
    const db = openSqlite(":memory:");
    cleanups.push(() => db.close());
    const store = new CompanionStore(db);
    store.configure({ modelRef: "test/one", allowContext: true, quiet: true });
    let llmCalls = 0;
    const llm = {
      async *stream() {
        llmCalls += 1;
        yield {
          type: "text-delta",
          delta: JSON.stringify({
            text: "东岸的潮汐航标，等你确认后我会记住。",
            proposal: { kind: "memory", text: "潮汐航标在海岸东侧" },
          }),
        };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const home = new HomeService(store, { engine: {} as never, llm: llm as never, agents: null, agentDefaultModel: null });
    const decideSpy = vi.fn(async () => ({ decision: "saved", record: { id: "impossible" } }));
    const dir = mkdtempSync(join(tmpdir(), "sf-proposal-retired-"));
    const exporter = new DesktopPresenceExporter({
      stateDirectory: join(dir, "presence"),
      port: 0,
      pollIntervalMs: 60_000,
      feed: () => ({ attention: [], commitments: [] }),
      chat: async (input: DesktopChatRequest, signal: AbortSignal) => {
        const turn = await home.ask(input, signal);
        return {
          threadId: turn.thread.id,
          threadTitle: turn.thread.title,
          userId: turn.user.id,
          assistantId: turn.assistant.id,
          createdAt: turn.assistant.createdAt,
          text: turn.assistant.text,
          model: turn.assistant.model ?? null,
          localOnly: turn.assistant.localOnly === true,
          sources: turn.assistant.sources,
          proposal: turn.assistant.proposal ?? null,
          notice: turn.assistant.notice ?? null,
        };
      },
      // A leftover option object from an old caller must never be reached by the retired path.
      decideProposal: decideSpy,
    } as DesktopPresenceExportOptions);
    cleanups.push(async () => {
      await exporter.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const address = await exporter.start();
    const pairing = JSON.parse(readFileSync(exporter.pairingFile, "utf8")) as { token: string };
    const auth = { Authorization: `Bearer ${pairing.token}`, "Content-Type": "application/json" };

    // /v1/chat still returns the proposal prompt content/source unchanged; nothing is auto-saved.
    const chatRes = await fetch(`${address.baseUrl}/v1/chat`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ requestId: "retire-chat-1", text: "潮汐航标在哪里？" }),
    });
    expect(chatRes.status).toBe(200);
    const chatBody = await chatRes.json() as { turn: { assistantId: string; text: string; proposal: unknown } };
    expect(chatBody.turn.text).toBe("东岸的潮汐航标，等你确认后我会记住。");
    expect(chatBody.turn.proposal).toEqual({ kind: "memory", text: "潮汐航标在海岸东侧" });
    expect(llmCalls).toBe(1);
    const messageId = chatBody.turn.assistantId;
    expect(store.records()).toHaveLength(0);
    expect(store.getMessage(messageId)?.savedRecordId).toBeUndefined();
    expect(store.messages(store.threads()[0]!.id)).toHaveLength(2);

    const attempts: Array<{ name: string; headers: Record<string, string>; body: string; method?: string }> = [
      { name: "correct paired Bearer save", headers: auth, body: JSON.stringify({ messageId, decision: "save" }) },
      { name: "missing Bearer", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messageId, decision: "save" }) },
      { name: "wrong Bearer", headers: { Authorization: "Bearer wrong-token", "Content-Type": "application/json" }, body: JSON.stringify({ messageId, decision: "save" }) },
      { name: "paired Bearer dismiss", headers: auth, body: JSON.stringify({ messageId, decision: "dismiss" }) },
      { name: "paired Bearer spoofed kind/text", headers: auth, body: JSON.stringify({ messageId, decision: "save", kind: "commitment", text: "伪造内容不应保存", dueAt: "2026-12-31T00:00:00.000Z" }) },
      { name: "paired Bearer invalid JSON", headers: auth, body: "not-json" },
      { name: "paired Bearer oversized body", headers: auth, body: JSON.stringify({ messageId, decision: "save", pad: "x".repeat(120_000) }) },
      { name: "GET without Bearer", headers: {}, body: "", method: "GET" },
      { name: "GET with paired Bearer", headers: auth, body: "", method: "GET" },
    ];
    for (const attempt of attempts) {
      const response = await fetch(`${address.baseUrl}/v1/chat/proposal`, {
        method: attempt.method ?? "POST",
        headers: attempt.headers,
        ...(attempt.method === "GET" ? {} : { body: attempt.body }),
        signal: AbortSignal.timeout(15_000),
      });
      expect(response.status, attempt.name).toBe(410);
      const payload = await response.json() as { ok: boolean; error: { code: string; message: string } };
      expect(payload.ok, attempt.name).toBe(false);
      expect(payload.error.code, attempt.name).toBe("DESKTOP_PROPOSAL_WRITE_RETIRED");
      expect(payload.error.message).toContain("主页");
    }
    expect(decideSpy).not.toHaveBeenCalled();
    expect(llmCalls).toBe(1);

    // Store truth is unchanged: the proposal is still pending, no record/version was created.
    const after = store.getMessage(messageId)!;
    expect(after.proposal).toEqual({ kind: "memory", text: "潮汐航标在海岸东侧" });
    expect(after.savedRecordId).toBeUndefined();
    expect(store.records()).toHaveLength(0);
    expect(store.history("cr_missing")).toHaveLength(0);
    expect(store.messages(store.threads()[0]!.id)).toHaveLength(2);

    // Unrelated surfaces remain intact: snapshot works and carrier stays an early 404.
    const snapshot = await fetch(`${address.baseUrl}/v1/snapshot`, { headers: { Authorization: `Bearer ${pairing.token}` } });
    expect(snapshot.status).toBe(200);
    const carrier = await fetch(`${address.baseUrl}/v1/carrier/status`, { headers: { Authorization: `Bearer ${pairing.token}` } });
    expect(carrier.status).toBe(404);
    expect(await carrier.json()).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });
});

describe("decideDesktopProposal — trusted in-process helper only", () => {
  it("keeps dismiss/save/idempotency/conflict/settings semantics on stored proposals", () => {
    const store = memoryStore("proposal-pure");
    const dismissedTurn = seedPending(store, { kind: "memory", text: "潮汐航标在海岸东侧" }, "pure-dismiss");
    const dismissedId = dismissedTurn.assistant.id;

    const dismissed = decideDesktopProposal(store, { messageId: dismissedId, decision: "dismiss" });
    expect(dismissed).toMatchObject({ decision: "dismissed", messageId: dismissedId, dismissedAt: expect.any(String) });
    expect(store.records()).toHaveLength(0);
    expect(store.getMessage(dismissedId)?.proposal).toEqual({ kind: "memory", text: "潮汐航标在海岸东侧" });
    expect(store.getMessage(dismissedId)?.proposalDismissed).toBe(true);
    expect(decideDesktopProposal(store, { messageId: dismissedId, decision: "dismiss" })).toEqual(dismissed);
    try {
      decideDesktopProposal(store, { messageId: dismissedId, decision: "save" });
      throw new Error("dismissed proposal must not save");
    } catch (error) {
      expect(error).toBeInstanceOf(CompanionError);
      expect((error as CompanionError).code).toBe("CONFLICT");
    }
    expect(store.records()).toHaveLength(0);

    const turn = seedPending(store, { kind: "memory", text: "潮汐航标在海岸东侧" }, "pure-1");
    const messageId = turn.assistant.id;

    const saved = decideDesktopProposal(store, { messageId, decision: "save" });
    expect(saved.decision).toBe("saved");
    if (saved.decision !== "saved") throw new Error("expected saved result");
    expect(saved.record).toMatchObject({
      kind: "memory", text: "潮汐航标在海岸东侧", messageId, version: 1,
    });
    expect(store.getMessage(messageId)?.savedRecordId).toBe(saved.record.id);
    expect(decideDesktopProposal(store, { messageId, decision: "save" })).toEqual(saved);
    expect(store.records()).toHaveLength(1);
    expect(() => decideDesktopProposal(store, { messageId, decision: "dismiss" })).toThrowError(CompanionError);
    expect(() => decideDesktopProposal(store, { messageId: "cm_missing", decision: "save" })).toThrowError(CompanionError);

    const commitment = seedPending(store, { kind: "commitment", text: "明天检查潮汐表", dueAt: "2026-12-22T01:00:00.000Z" }, "pure-2", "记住：明天检查潮汐表");
    const savedCommitment = decideDesktopProposal(store, { messageId: commitment.assistant.id, decision: "save" });
    expect(savedCommitment.decision).toBe("saved");
    if (savedCommitment.decision === "saved") {
      expect(savedCommitment.record).toMatchObject({ kind: "commitment", text: "明天检查潮汐表", dueAt: "2026-12-22T01:00:00.000Z" });
    }

    const quiet = seedPending(store, { kind: "quiet", quiet: true, text: "开启免打扰" }, "pure-3", "安静一点");
    try {
      decideDesktopProposal(store, { messageId: quiet.assistant.id, decision: "save" });
      throw new Error("setting proposal must be rejected by the ordinary-record helper");
    } catch (error) {
      expect(error).toBeInstanceOf(CompanionError);
      expect((error as CompanionError).code).toBe("INVALID");
    }
    expect(store.records()).toHaveLength(2);
  });
});
