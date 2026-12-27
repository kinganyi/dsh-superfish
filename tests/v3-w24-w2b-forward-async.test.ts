/**
 * W2-B K7 — ForwardService async real delivery confirmation + owner-only w24 forward route.
 * Uses the real Sample-2 in-memory schema (seedSample2Preview) so target validation is real.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { ensureSample2Schema, seedSample2Preview } from "../src/storage/placement-store.ts";
import { ForwardService } from "../src/app/forward-service.ts";
import { createW24ForwardRouter } from "../src/host/routes/w24-forward-routes.ts";

const T0 = "2026-12-27T10:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function freshDb() {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
  ensureMigrations(db, "control");
  ensureSample2Schema(db);
  seedSample2Preview(db);
  return db;
}

function makeService(deliverPort?: (input: unknown) => unknown) {
  const db = freshDb();
  return new ForwardService({
    db, now: () => T0,
    ...(deliverPort ? { deliverPort: deliverPort as never } : {}),
  });
}

const BASE = { kind: "to_session", targetSessionUid: "sess_writer", text: "请把第三集开头改短", sourceLabel: "剧本会话" } as const;

describe("W2-B K7 — ForwardService.deliverAsync real receipt", () => {
  it("delivers via the injected port and reports a real delivered receipt (never a read claim)", async () => {
    const port = vi.fn(async () => ({ ok: true, status: "delivered" as const }));
    const service = makeService(port);
    const receipt = await service.deliverAsync({ ...BASE, requestId: "w2b-fwd-1" });
    expect(receipt).toMatchObject({
      status: "delivered", targetSessionUid: "sess_writer", requestId: "w2b-fwd-1", attemptedAt: T0,
    });
    expect(port).toHaveBeenCalledTimes(1);
    expect(String(receipt.message ?? "")).toBe("已交由宿主投递");
    expect(JSON.stringify(receipt)).not.toMatch(/已读|已接手/);
  });

  it("same requestId is idempotent: the second submit returns the first receipt with zero extra sends", async () => {
    const port = vi.fn(async () => ({ ok: true, status: "delivered" as const }));
    const service = makeService(port);
    const first = await service.deliverAsync({ ...BASE, requestId: "w2b-fwd-idem" });
    const second = await service.deliverAsync({ ...BASE, requestId: "w2b-fwd-idem" });
    expect(port).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ status: first.status, requestId: first.requestId });
    expect(second.deduplicated).toBe(true);
    expect(service.getAsyncReceipt("w2b-fwd-idem")?.status).toBe("delivered");
    // two synchronous submissions racing also share the one in-flight attempt
    const port2 = vi.fn(async () => ({ ok: true }));
    const service2 = makeService(port2);
    const [a, b] = await Promise.all([
      service2.deliverAsync({ ...BASE, requestId: "w2b-fwd-race" }),
      service2.deliverAsync({ ...BASE, requestId: "w2b-fwd-race" }),
    ]);
    expect(port2).toHaveBeenCalledTimes(1);
    expect(a.status).toBe("delivered");
    expect(b.status).toBe("delivered");
  });

  it("a throwing port returns status:'failed' with the error, never a fake success", async () => {
    const service = makeService(() => { throw new Error("host down"); });
    const receipt = await service.deliverAsync({ ...BASE, requestId: "w2b-fwd-fail" });
    expect(receipt.status).toBe("failed");
    expect(receipt.error).toContain("host down");
    expect(receipt.attemptedAt).toBe(T0);
    const rejected = await makeService(async () => ({ ok: false, error: "rate limited" }))
      .deliverAsync({ ...BASE, requestId: "w2b-fwd-reject" });
    expect(rejected.status).toBe("failed");
    expect(rejected.error).toContain("rate limited");
  });

  it("a queued result reports queuedCount; missing port / unknown target / cross_tool are honest failures", async () => {
    const queued = await makeService(async () => ({ ok: true, status: "queued" as const, queuedCount: 3 }))
      .deliverAsync({ ...BASE, requestId: "w2b-fwd-queued" });
    expect(queued).toMatchObject({ status: "queued", queuedCount: 3 });
    expect(queued.message).toBe("已进入投递队列");

    const noPort = await makeService().deliverAsync({ ...BASE, requestId: "w2b-fwd-noport" });
    expect(noPort.status).toBe("failed");
    expect(noPort.error).toBe("FORWARD_DELIVERY_PORT_NOT_CONFIGURED");

    const unknown = await makeService(async () => ({ ok: true }))
      .deliverAsync({ ...BASE, targetSessionUid: "sess_missing", requestId: "w2b-fwd-missing" });
    expect(unknown.status).toBe("failed");
    expect(unknown.error).toBe("FORWARD_TARGET_SESSION_NOT_FOUND");

    const cross = await makeService(async () => ({ ok: true }))
      .deliverAsync({ kind: "cross_tool", text: "x", sourceLabel: "x", requestId: "w2b-fwd-cross" });
    expect(cross.status).toBe("failed");
  });

  it("to_peer validates the BOT and uses its real session for the receipt", async () => {
    const port = vi.fn(async () => ({ ok: true, status: "delivered" as const }));
    const service = makeService(port);
    const receipt = await service.deliverAsync({ kind: "to_peer", targetBotId: "bot_paper", text: "你好", sourceLabel: "x", requestId: "w2b-fwd-peer" });
    expect(receipt).toMatchObject({ status: "delivered", targetBotId: "bot_paper", targetSessionUid: "sess_writer" });
    expect(port).toHaveBeenCalledWith(expect.objectContaining({ kind: "to_peer", targetBotId: "bot_paper" }));
  });
});

describe("W2-B K7 — owner-only w24 forward route", () => {
  it("requireOwner first; delivered data carries the receipt; receipt lookup is idempotent", async () => {
    const service = makeService(vi.fn(async () => ({ ok: true, status: "delivered" as const })));
    const router = createW24ForwardRouter({ forwardService: service });
    const denied = await router({ method: "POST", path: "/superfish/api/v3/w24-forward/deliver", isOwner: false, body: { ...BASE, requestId: "r1" } });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe("OWNER_REQUIRED");

    const ok = await router({ method: "POST", path: "/superfish/api/v3/w24-forward/deliver", isOwner: true, body: { ...BASE, requestId: "w2b-route-1" } });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: "delivered", requestId: "w2b-route-1" });

    const receipt = await router({ method: "GET", path: "/superfish/api/v3/w24-forward/receipts/w2b-route-1", isOwner: true });
    expect(receipt.status).toBe(200);
    expect(receipt.body.data).toMatchObject({ requestId: "w2b-route-1", status: "delivered" });
    const missing = await router({ method: "GET", path: "/superfish/api/v3/w24-forward/receipts/nope", isOwner: true });
    expect(missing.status).toBe(404);
  });
});
