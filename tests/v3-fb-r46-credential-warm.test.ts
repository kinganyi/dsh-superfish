// @vitest-environment node
/**
 * R-46 (IN-2026-12-29-008): credential reveal performance.
 *
 * Covers the backend half:
 *  - `createProjectSecretCodec().warm()` starts the short-lived PowerShell/DPAPI helper
 *    with one harmless 33-byte protect frame (no credential material), merges concurrent
 *    warm-ups (single-flight), never caches failures, and keeps `seal`/`open` queued behind it.
 *  - `LibraryService.warmOwner()` guards unsupported/failed warm-ups behind the friendly message.
 *  - `POST /library/warm` sits behind the owner gate and answers `{ warmed: true }` for `{}`.
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  createProjectSecretCodec,
  type ProjectSecretCodecOptions,
} from "../src/host/project-secret.ts";
import { LibraryError, LibraryService } from "../src/app/library-service.ts";
import { tryHandleLibraryRoutes } from "../src/host/routes/library-routes.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

const UNAVAILABLE = /无法使用 Windows 用户凭据保护/;
const GUARDED = "本机凭据保护不可用，请检查 Windows 账户与运行环境。";
const canUse = createProjectSecretCodec().supported();

type Spawn = NonNullable<ProjectSecretCodecOptions["spawnProcess"]>;

/** In-process stand-in for the long-lived PowerShell helper, speaking the exact 4-byte length frame. */
class FakeHelper extends EventEmitter {
  readonly stdin: EventEmitter & { write: (chunk: Buffer) => boolean };
  readonly stdout = new EventEmitter();
  readonly frames: Array<{ header: number; body: Buffer }> = [];
  killed = false;
  exitCode: number | null = null;
  private buffer = Buffer.alloc(0);
  private replied = 0;
  private readonly mode: "manual" | "auto" | "exit";
  private readonly autoDelayMs: number;

  constructor(mode: "manual" | "auto" | "exit", autoDelayMs = 0) {
    super();
    this.mode = mode;
    this.autoDelayMs = autoDelayMs;
    const stdin = new EventEmitter() as EventEmitter & { write: (chunk: Buffer) => boolean };
    stdin.write = (chunk: Buffer) => {
      this.onData(chunk);
      return true;
    };
    this.stdin = stdin;
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    return true;
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 4) return;
      const header = this.buffer.readInt32LE(0);
      const size = Math.abs(header);
      if (this.buffer.length < 4 + size) return;
      const body = Buffer.from(this.buffer.subarray(4, 4 + size));
      this.buffer = this.buffer.subarray(4 + size);
      this.frames.push({ header, body });
      if (this.mode === "exit") {
        this.exitCode = 7;
        this.emit("exit", 7, null);
        return;
      }
      if (this.mode === "auto") setTimeout(() => this.reply(header, body), this.autoDelayMs);
    }
  }

  replyNext(): void {
    const frame = this.frames[this.replied];
    if (!frame) throw new Error("FakeHelper: no pending frame to answer");
    this.replied += 1;
    this.reply(frame.header, frame.body);
  }

  private reply(header: number, body: Buffer): void {
    // Fake crypto: the payload after the 32-byte entropy is the blob for both directions.
    const out = Buffer.from(body.subarray(32));
    const len = Buffer.alloc(4);
    len.writeUInt32LE(out.length);
    this.stdout.emit("data", Buffer.concat([len, out]));
  }
}

function helperSpawn(create: () => FakeHelper): { spawn: Spawn; helpers: FakeHelper[] } {
  const helpers: FakeHelper[] = [];
  const spawn = (() => {
    const helper = create();
    helpers.push(helper);
    return helper;
  }) as unknown as Spawn;
  return { spawn, helpers };
}

describe("R-46 project-secret warm()", () => {
  it("sends exactly one all-zero 33-byte protect frame per warm, resolves, and merges concurrent calls", async () => {
    if (!canUse) return;
    const { spawn, helpers } = helperSpawn(() => new FakeHelper("manual"));
    const codec = createProjectSecretCodec({ spawnProcess: spawn, jobTimeoutMs: 3000, idleTimeoutMs: 5000 });

    const first = codec.warm();
    const second = codec.warm();
    const third = codec.warm();
    expect(first).toBe(second);
    expect(second).toBe(third);
    expect(helpers).toHaveLength(1);
    await vi.waitFor(() => expect(helpers[0]!.frames).toHaveLength(1));

    const frame = helpers[0]!.frames[0]!;
    expect(frame.header).toBe(33);
    expect(frame.body).toHaveLength(33);
    expect(frame.body.every(byte => byte === 0)).toBe(true);
    expect(helpers[0]!.frames).toHaveLength(1);

    helpers[0]!.replyNext();
    await expect(first).resolves.toBeUndefined();

    // After settling, a new warm reuses the idle helper (no new process) and carries no state.
    const fourth = codec.warm();
    expect(fourth).not.toBe(first);
    expect(helpers).toHaveLength(1);
    await vi.waitFor(() => expect(helpers[0]!.frames).toHaveLength(2));
    expect(helpers[0]!.frames[1]!.header).toBe(33);
    helpers[0]!.replyNext();
    await expect(fourth).resolves.toBeUndefined();

    codec.dispose();
  });

  it("never caches a failed warm; a later warm retries on a fresh helper and dispose() rejects with UNAVAILABLE", async () => {
    if (!canUse) return;
    let calls = 0;
    const helpers: FakeHelper[] = [];
    const spawnProcess = (() => {
      calls += 1;
      const helper = new FakeHelper(calls === 1 ? "exit" : "manual");
      helpers.push(helper);
      return helper;
    }) as unknown as Spawn;

    const codec = createProjectSecretCodec({ spawnProcess, jobTimeoutMs: 2000, idleTimeoutMs: 5000 });
    await expect(codec.warm()).rejects.toThrow(UNAVAILABLE);
    expect(calls).toBe(1);

    const retry = codec.warm();
    await vi.waitFor(() => expect(helpers[1]?.frames).toHaveLength(1));
    helpers[1]!.replyNext();
    await expect(retry).resolves.toBeUndefined();
    expect(calls).toBe(2);

    codec.dispose();
    await expect(codec.warm()).rejects.toThrow(UNAVAILABLE);
  });

  it("rejects warm with UNAVAILABLE when the Windows PowerShell helper is unavailable", async () => {
    const root = process.env.SystemRoot;
    delete process.env.SystemRoot;
    try {
      const codec = createProjectSecretCodec();
      expect(codec.supported()).toBe(false);
      await expect(codec.warm()).rejects.toThrow(UNAVAILABLE);
      codec.dispose();
    } finally {
      if (root !== undefined) process.env.SystemRoot = root;
    }
  });

  it("keeps seal/open semantics intact when queued behind an in-flight warm", async () => {
    if (!canUse) return;
    const { spawn, helpers } = helperSpawn(() => new FakeHelper("manual"));
    const codec = createProjectSecretCodec({ spawnProcess: spawn, jobTimeoutMs: 3000, idleTimeoutMs: 5000 });

    const warm = codec.warm();
    const sealed = codec.seal("library", "item-r46", "demo-placeholder-value");
    await vi.waitFor(() => expect(helpers[0]!.frames).toHaveLength(1));
    expect(helpers[0]!.frames[0]!.header).toBe(33);
    helpers[0]!.replyNext();
    await expect(warm).resolves.toBeUndefined();

    await vi.waitFor(() => expect(helpers[0]!.frames).toHaveLength(2));
    expect(helpers[0]!.frames[1]!.header).toBe(32 + Buffer.byteLength("demo-placeholder-value"));
    helpers[0]!.replyNext();
    const envelope = await sealed;
    expect(envelope.startsWith("dpapi-user-v1:")).toBe(true);

    const opened = codec.open("library", "item-r46", envelope);
    await vi.waitFor(() => expect(helpers[0]!.frames).toHaveLength(3));
    helpers[0]!.replyNext();
    await expect(opened).resolves.toBe("demo-placeholder-value");
    codec.dispose();
  });
});

describe("R-46 LibraryService.warmOwner()", () => {
  function serviceWith(crypto: { supported: () => boolean; warm?: () => Promise<void> }) {
    return new LibraryService(null as never, null as never, {
      seal: async () => "",
      open: async () => "",
      ...crypto,
    });
  }

  it("calls crypto.warm() when supported and tolerates a codec without warm", async () => {
    const warm = vi.fn(async () => {});
    await expect(serviceWith({ supported: () => true, warm }).warmOwner()).resolves.toBeUndefined();
    expect(warm).toHaveBeenCalledTimes(1);
    await expect(serviceWith({ supported: () => true }).warmOwner()).resolves.toBeUndefined();
  });

  it("rejects unsupported or failed warm-ups with the guarded LibraryError and leaks no internal detail", async () => {
    const warm = vi.fn(async () => {});
    let unsupported: unknown;
    try { await serviceWith({ supported: () => false, warm }).warmOwner(); } catch (error) { unsupported = error; }
    expect(unsupported).toBeInstanceOf(LibraryError);
    expect((unsupported as Error).message).toBe(GUARDED);
    expect(warm).not.toHaveBeenCalled();

    const boom = vi.fn(async () => { throw new Error("internal PowerShell stack detail"); });
    let failed: unknown;
    try { await serviceWith({ supported: () => true, warm: boom }).warmOwner(); } catch (error) { failed = error; }
    expect(failed).toBeInstanceOf(LibraryError);
    expect((failed as Error).message).toBe(GUARDED);
    expect((failed as Error).message).not.toContain("internal");
    expect(boom).toHaveBeenCalledTimes(1);
  });
});

describe("R-46 POST /library/warm route", () => {
  type Reply = { status: number; ok: boolean; data: unknown; error: { code: string; message: string } | null };
  function routeCtx(isOwner: boolean, library: unknown, body: Record<string, unknown> = {}) {
    const replies: Reply[] = [];
    const readBody = vi.fn(async () => ({ body, rawText: JSON.stringify(body) }));
    const rctx = {
      req: {} as never,
      res: { destroyed: false } as never,
      peer: undefined,
      method: "POST",
      subpath: "/library/warm",
      seg: ["library", "warm"],
      sp: new URLSearchParams(),
      isOwner,
      deps: { library },
      readJsonBodyOrReply: readBody,
      sendJson: (status: number, ok: boolean, data: unknown, error: Reply["error"]) => {
        replies.push({ status, ok, data, error });
      },
      denyOwnerRequired: () => replies.push({
        status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "该接口仅限宿主所有者（owner）访问与操作" },
      }),
      requireOwner: () => {
        if (isOwner) return true;
        replies.push({
          status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "该接口仅限宿主所有者（owner）访问与操作" },
        });
        return false;
      },
    } as unknown as RouteContext;
    return { rctx, replies, readBody };
  }

  it("fails closed for a non-owner before reading the body or touching the service", async () => {
    const warmOwner = vi.fn(async () => {});
    const { rctx, replies, readBody } = routeCtx(false, { warmOwner });
    await expect(tryHandleLibraryRoutes(rctx)).resolves.toBe(true);
    expect(warmOwner).not.toHaveBeenCalled();
    expect(readBody).not.toHaveBeenCalled();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED" } });
  });

  it("accepts an empty body for the owner, calls warmOwner once and answers 200 { warmed: true }", async () => {
    const warmOwner = vi.fn(async () => {});
    const { rctx, replies, readBody } = routeCtx(true, { warmOwner }, {});
    await expect(tryHandleLibraryRoutes(rctx)).resolves.toBe(true);
    expect(readBody).toHaveBeenCalledWith(160 * 1024);
    expect(warmOwner).toHaveBeenCalledTimes(1);
    expect(replies).toEqual([{ status: 200, ok: true, data: { warmed: true }, error: null }]);
  });

  it("maps a guarded warm failure to 400 LIBRARY_INVALID and an unexpected failure to 503 LIBRARY_UNAVAILABLE", async () => {
    const invalid = routeCtx(true, { warmOwner: vi.fn(async () => { throw new LibraryError(GUARDED); }) });
    await tryHandleLibraryRoutes(invalid.rctx);
    expect(invalid.replies).toEqual([{
      status: 400, ok: false, data: null, error: { code: "LIBRARY_INVALID", message: GUARDED },
    }]);

    const unavailable = routeCtx(true, { warmOwner: vi.fn(async () => { throw new Error("boom internal"); }) });
    await tryHandleLibraryRoutes(unavailable.rctx);
    expect(unavailable.replies).toEqual([{
      status: 503, ok: false, data: null, error: { code: "LIBRARY_UNAVAILABLE", message: "资料服务暂不可用，请稍后重试。" },
    }]);
  });
});
