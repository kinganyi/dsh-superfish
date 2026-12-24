/**
 * REV-FIX-A hardening regression suite.
 *
 * A1: route-helpers.ts `isRealHttpExchange` must require a genuine Node HTTP socket
 *     exchange, not only `instanceof` (Object.create(prototype) / Proxy forgeries fail).
 * A2: redact.ts must cover the remaining leaked shapes: full-width equals, JSON-escaped
 *     quotes, URL percent-encoded separators, nested wrapper brackets (up to 3 levels).
 * A3: analysis-runner / engine prompt exits must pass free text through the read-side
 *     redaction gate (triageReason, vault titles, memory-consolidate titles; the
 *     taste_distill derived task payload cleaned without touching the revision ledger).
 */
import { mkdtempSync, rmSync } from "node:fs";
import * as nodeHttp from "node:http";
import * as nodeNet from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRouteContext,
  isVerifiedOwnerHttpContext,
  readVerifiedOwnerContext,
} from "../src/host/route-helpers.ts";
import {
  containsUnredactedCredential,
  readCorpusTextSafe,
  redactCorpusText,
} from "../src/domain/redact.ts";
import { AnalysisRunner } from "../src/app/analysis-runner.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { ApprovalTicketStore } from "../src/storage/approval-ticket-store.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { CompanionCapabilityInvocationStore } from "../src/storage/companion-capability-invocation-store.ts";
import { CompanionCapabilityGrantStore } from "../src/storage/companion-capability-grant-store.ts";
import { CompanionCapabilityGrantRequestStore } from "../src/storage/companion-capability-grant-request-store.ts";
import { CompanionCapabilityGateway } from "../src/app/companion-capability-gateway.ts";
import { CompanionCapabilityGrantRequestService } from "../src/app/companion-capability-grant-request-service.ts";
import {
  COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
  registerCompanionBuiltinCapabilities,
} from "../src/app/companion-capability-builtin.ts";
import { applyHandoffDrafts, openOwnerRouteLoopback } from "../scripts/verify-3.0-p0-security.mjs";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } }
});

const OWNER = "owner-rev-auth-redact";
const T0 = "2026-12-24T00:00:00.000Z";
const SCOPE = "global:read";

// ── A1 · route-helpers HTTP exchange authenticity ───────────────────────────────────────────

function forgedCtx(req: unknown, res: unknown) {
  return createRouteContext({
    req: req as nodeHttp.IncomingMessage,
    res: res as nodeHttp.ServerResponse,
    peer: { principal: { kind: "owner", id: "human-owner-rev-a1" } },
    method: "POST",
    subpath: "/x",
    seg: [],
    sp: new URLSearchParams(),
    isOwner: true,
    startedMs: Date.now(),
    deps: { engine: {}, outbox: {} } as never,
  });
}

function makeGrantEnv() {
  const db = openSqlite(":memory:");
  ensureMigrations(db, "control");
  applyHandoffDrafts(db);
  let ms = Date.parse(T0);
  const clock = { now: () => new Date(ms).toISOString(), advance: (d: number) => { ms += d; } };
  const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  const registered = registerCompanionBuiltinCapabilities(registry);
  if (!registered.ok) throw new Error("builtin registration failed");
  const builtinId = registry.listCapabilities().find((x) => x.stableKey === COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY)!.id;
  if (!registry.configureCapabilityOwner({
    capabilityId: builtinId, enabled: true, allowAuto: false, allowedScopes: [SCOPE], now: clock.now(),
  }).ok) throw new Error("configureCapabilityOwner failed");
  const gateway = new CompanionCapabilityGateway({
    registryStore: registry,
    invocationsStore: new CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now: clock.now }),
    grantsStore: new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now }),
    handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: () => ({ service: "superfish", readOnly: true }) },
    now: clock.now,
    monotonicNowMs: () => 0,
  });
  const requestStore = new CompanionCapabilityGrantRequestStore(db, { ownerId: OWNER, now: clock.now });
  const ticketStore = new ApprovalTicketStore(db, { now: clock.now });
  const service = new CompanionCapabilityGrantRequestService({
    requestStore,
    grantStore: new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now }),
    registryStore: registry,
    gateway,
    approvalTicketStore: ticketStore,
    now: clock.now,
  });
  const close = (): void => { try { db.close(); } catch { /* ignore */ } };
  return { db, ticketStore, service, builtinId, close };
}

describe("REV-A1 · isRealHttpExchange rejects prototype-forged HTTP exchanges", () => {
  it("Object.create(IncomingMessage.prototype/ServerResponse.prototype) is not a verified owner context", () => {
    const fakeReq = Object.create(nodeHttp.IncomingMessage.prototype) as nodeHttp.IncomingMessage;
    const fakeRes = Object.create(nodeHttp.ServerResponse.prototype) as nodeHttp.ServerResponse;
    expect(fakeReq instanceof nodeHttp.IncomingMessage).toBe(true);
    expect(fakeRes instanceof nodeHttp.ServerResponse).toBe(true);
    expect(fakeReq.socket).toBeUndefined();
    const rctx = forgedCtx(fakeReq, fakeRes);
    expect(rctx.requireOwner()).toBe(true);
    expect(isVerifiedOwnerHttpContext(rctx)).toBe(false);
    expect(readVerifiedOwnerContext(rctx)).toBeUndefined();
  });

  it("Object.create forge cannot redeem a capability ticket (FORGED_OWNER_PEER, ticket not consumed)", () => {
    const env = makeGrantEnv();
    try {
      const submitted = env.service.submit({
        capabilityId: env.builtinId, scope: SCOPE, callId: "call-rev-a1-forged",
        agentId: "agent-rev-a1", sessionId: "sess-rev-a1",
      });
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const before = JSON.stringify(env.ticketStore.get(submitted.data.requestId));
      const forged = forgedCtx(
        Object.create(nodeHttp.IncomingMessage.prototype),
        Object.create(nodeHttp.ServerResponse.prototype),
      );
      let code: string | null = null;
      try { env.service.decideFromAuthenticatedOwnerRoute(forged, submitted.data.requestId, "allow"); }
      catch (err) { code = (err as { code?: string }).code ?? String(err); }
      expect(code).toBe("FORGED_OWNER_PEER");
      expect(JSON.stringify(env.ticketStore.get(submitted.data.requestId))).toBe(before);
    } finally { env.close(); }
  });

  it("plain literal objects and Proxy getPrototypeOf forgeries are rejected too", () => {
    const literal = forgedCtx({}, { writeHead() {}, end() {} });
    expect(literal.requireOwner()).toBe(true);
    expect(isVerifiedOwnerHttpContext(literal)).toBe(false);

    const proxyReq = new Proxy({}, { getPrototypeOf: () => nodeHttp.IncomingMessage.prototype });
    const proxyRes = new Proxy({}, { getPrototypeOf: () => nodeHttp.ServerResponse.prototype });
    expect(proxyReq instanceof nodeHttp.IncomingMessage).toBe(true);
    const proxied = forgedCtx(proxyReq, proxyRes);
    expect(proxied.requireOwner()).toBe(true);
    expect(isVerifiedOwnerHttpContext(proxied)).toBe(false);
    expect(readVerifiedOwnerContext(proxied)).toBeUndefined();
  });

  it("a real loopback node:http exchange is still a verified owner context (positive control)", async () => {
    const loop = await openOwnerRouteLoopback(
      { createRouteContext },
      { principalId: "human-owner-rev-a1" },
    );
    try {
      const verified = await loop.call((rctx: unknown) => {
        const ctx = rctx as ReturnType<typeof createRouteContext>;
        expect(ctx.requireOwner()).toBe(true);
        const req = (ctx as unknown as { req: nodeHttp.IncomingMessage }).req;
        expect(req.socket instanceof nodeNet.Socket).toBe(true);
        expect(typeof req.socket.remotePort).toBe("number");
        return isVerifiedOwnerHttpContext(ctx);
      });
      expect(verified).toBe(true);
    } finally { await loop.close(); }
  });
});

// ── A2 · redact.ts remaining boundary leaks ────────────────────────────────────────────────

describe("REV-A2 · redact.ts closes full-width / JSON-escaped / percent-encoded / nested-wrapper leaks", () => {
  const VARIANTS: ReadonlyArray<{ readonly id: string; readonly text: string; readonly needle: string }> = [
    { id: "fullwidth-equals-password", text: "密码＝Ab9xK2p", needle: "Ab9xK2p" },
    { id: "fullwidth-equals-token", text: "token＝Ab9xK2p", needle: "Ab9xK2p" },
    { id: "json-escaped-string", text: JSON.stringify({ msg: 'password="Ab9xK2p"' }), needle: "Ab9xK2p" },
    { id: "json-escaped-fragment", text: 'password=\\"Ab9xK2p\\"', needle: "Ab9xK2p" },
    { id: "url-percent-encoded", text: "password%3DAb9xK2p", needle: "Ab9xK2p" },
    { id: "url-percent-encoded-query", text: "?note=token%3DAb9xK2p", needle: "Ab9xK2p" },
    { id: "nested-parens-double", text: "password=((Ab9xK2p))", needle: "Ab9xK2p" },
    { id: "nested-mixed-brackets", text: "token=[(Ab9xK2p)]", needle: "Ab9xK2p" },
    { id: "nested-parens-triple-quoted", text: 'password=((("Ab9xK2p")))', needle: "Ab9xK2p" },
  ];

  it("every previously leaked shape is redacted, marked and idempotent", () => {
    for (const v of VARIANTS) {
      const res = redactCorpusText(v.text, 0);
      expect(res.redactedCount, `${v.id}: ${v.text}`).toBeGreaterThan(0);
      expect(res.storedText.includes(v.needle), `${v.id} leaked: ${res.storedText}`).toBe(false);
      expect(res.storedText, v.id).toContain("已脱敏");
      expect(containsUnredactedCredential(v.text), v.id).toBe(true);
      const again = redactCorpusText(res.storedText, 0);
      expect(again.redactedCount, `${v.id} not idempotent`).toBe(0);
      expect(again.storedText).toBe(res.storedText);
    }
    // The JSON-escaped text must remain parseable after the in-place redaction.
    const jsonText = VARIANTS.find((v) => v.id === "json-escaped-string")!.text;
    const stored = redactCorpusText(jsonText, 0).storedText;
    expect(() => JSON.parse(stored)).not.toThrow();
    expect(JSON.stringify(JSON.parse(stored))).not.toContain("Ab9xK2p");
  });

  it("common prose negatives remain untouched (no false positives)", () => {
    for (const text of [
      "password is required",
      "password = column_name",
      "token: string",
      "password is weak",
      "token is valid",
      "password reset instructions",
    ]) {
      expect(redactCorpusText(text, 0).redactedCount, text).toBe(0);
      expect(redactCorpusText(text, 0).storedText).toBe(text);
    }
  });
});

// ── A3 · analysis / evolution prompt exit redaction ───────────────────────────────────────

const PROMPT_SECRET = "SecretAb9#";

function handlersOf(runner: AnalysisRunner): Map<string, {
  buildPrompt: (chunk: ReadonlyArray<Record<string, unknown>>, ctx: unknown) => { prompt: string; system: string };
}> {
  return (runner as unknown as { handlers: Map<string, any> }).handlers;
}

function makeRunner(): AnalysisRunner {
  return new AnalysisRunner({
    engine: {} as never,
    llm: null,
    outbox: { flush: async () => undefined } as never,
  });
}

describe("REV-A3-1 · analysis-runner prompt free text passes readCorpusTextSafe", () => {
  it("corpus_distill triageReason is redacted before entering the prompt", () => {
    const handlers = handlersOf(makeRunner());
    const h = handlers.get("corpus_distill")!;
    const prompt = h.buildPrompt(
      [{
        segmentId: 1, host: "dsh", sessionId: "s-1", loc: "l-1", role: "assistant",
        occurredAt: "2026-01-01T00:00:00.000Z",
        triageReason: `粗筛理由：password=${PROMPT_SECRET} 原话引用`,
        text: "普通正文内容。",
      }],
      { existingMemories: [] },
    ).prompt;
    expect(prompt.includes(PROMPT_SECRET)).toBe(false);
    expect(prompt).toContain("已脱敏");
  });

  it("vault_analysis and memory_consolidate titles/excerpts are redacted too", () => {
    const handlers = handlersOf(makeRunner());
    const vaultPrompt = handlers.get("vault_analysis")!.buildPrompt(
      [{ docId: "d-1", relPath: "a.md", title: `文档标题 password=${PROMPT_SECRET}`, excerpt: `摘要 password=${PROMPT_SECRET}` }],
      { existingMemories: [], categoryVocabulary: [] },
    ).prompt;
    expect(vaultPrompt.includes(PROMPT_SECRET)).toBe(false);
    expect(vaultPrompt).toContain("已脱敏");

    const memPrompt = handlers.get("memory_consolidate")!.buildPrompt(
      [{
        entryId: "m-1", scopeKind: "bot", scopeId: "b-1", kind: "lesson",
        title: `记忆标题 password=${PROMPT_SECRET}`, excerpt: `记忆摘录 password=${PROMPT_SECRET}`,
        tags: [], updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      { existingMemories: [], existingFunctions: [] },
    ).prompt;
    expect(memPrompt.includes(PROMPT_SECRET)).toBe(false);
    expect(memPrompt).toContain("已脱敏");
  });
});

const FULL_OWNER_ATTR = {
  actorKind: "human" as const,
  actorId: "owner",
  onBehalfOf: "human:owner",
  recordedBy: "panel:evolution",
  delegationRef: "human_gate:evolution.adopt",
};

function makeEngineHarness() {
  const dir = mkdtempSync(join(tmpdir(), "sf-rev-auth-redact-"));
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch { /* ignore */ } });
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => { try { storage.close(); } catch { /* ignore */ } });
  const engine = new SuperfishEngine(storage);
  return { storage, engine };
}

describe("REV-A3-2 · taste_distill derived payload is cleaned while the revision ledger stays raw", () => {
  it("historical unredacted beforeSnapshot does not leak into the taste_distill task payload", () => {
    const { storage, engine } = makeEngineHarness();
    const proposed = engine.proposeEvolutionItem({
      scopeId: "REV-A3偏好域", kind: "lesson", title: "干净提案标题", body: "干净原稿正文。",
      tags: ["安全"], proposedBy: "rev-a3-probe", proposerKind: "worker", autoPreflight: true,
    });
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;

    const legacyTitle = `历史原稿标题 password=${PROMPT_SECRET}`;
    const legacyBody = `历史原稿正文：先用 password=${PROMPT_SECRET} 登录，再继续。`;
    storage.memoryDb
      .prepare("UPDATE mem_admissions SET title = ?, body = ?, content_hash = ?, ready_state = 'ready' WHERE proposal_id = ?")
      .run(legacyTitle, legacyBody, "0".repeat(64), proposed.data.proposalId);

    const res = engine.adoptEvolutionProposal({
      proposalId: proposed.data.proposalId,
      editedTitle: "修订后的干净标题",
      editedBody: "修订后的干净正文，补充可复用做法。",
      actorId: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
      attribution: FULL_OWNER_ATTR,
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    expect(res.data.tasteTaskId).toBeTruthy();

    const task = (storage as unknown as {
      getAiTask(id: string): { readonly payload: Record<string, unknown> } | null;
    }).getAiTask(res.data.tasteTaskId!);
    expect(task).toBeTruthy();
    const payload = task!.payload;
    const serial = JSON.stringify(payload);
    expect(serial.includes(PROMPT_SECRET)).toBe(false);
    expect(serial).toContain("已脱敏");
    expect(String(payload.originalTitle ?? "")).toContain("已脱敏");
    expect(String(payload.originalExcerpt ?? "")).toContain("已脱敏");
    expect(String(payload.originalBody ?? "")).not.toContain(PROMPT_SECRET);

    // The revision ledger keeps the original proposal snapshot verbatim (append-only evidence).
    const rev0 = storage.memoryDb
      .prepare("SELECT title, body FROM mem_admission_edits WHERE proposal_id = ? AND revision = 0")
      .get(proposed.data.proposalId) as Record<string, unknown> | undefined;
    expect(rev0).toBeTruthy();
    expect(String(rev0!.body)).toContain(PROMPT_SECRET);
    expect(String(rev0!.title)).toContain(PROMPT_SECRET);
  });
});
