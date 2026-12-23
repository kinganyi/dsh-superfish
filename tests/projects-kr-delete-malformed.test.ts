import { afterEach, describe, expect, it } from "vitest";
import { createServer, type AddressInfo } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";

type Listener = (...args: unknown[]) => unknown;

const OWNER_PEER = { id: "peer-owner", principal: { kind: "owner", id: "owner" } } as const;
const API_PREFIX = "/superfish/api";

/** 与真实 cordis ctx 同形的最小 Fake ctx：不挂任何真实宿主事件。 */
function createFakeHostContext() {
  const ctx = {
    on(_event: string, _listener: Listener, _options?: unknown): () => void {
      return () => {};
    },
    get(_name: string): unknown {
      return undefined;
    },
    webServer: { register: () => () => {} },
    logger: {
      info() {},
      warn() {},
      error() {},
    },
  };
  return ctx;
}

/** 严格 mock：第二次 writeHead 立即抛 Node 同名错误 ERR_HTTP_HEADERS_SENT（旧代码会在此炸裂）。 */
function createStrictResponse() {
  let sent = false;
  let writeHeadCalls = 0;
  let statusCode = 0;
  let payload = "";
  return {
    get headersSent() {
      return sent;
    },
    get writeHeadCalls() {
      return writeHeadCalls;
    },
    get statusCode() {
      return statusCode;
    },
    get payload() {
      return payload;
    },
    writeHead(code: number) {
      writeHeadCalls += 1;
      if (sent) {
        const err = new Error("Cannot set headers after they are sent to the client") as Error & { code?: string };
        err.code = "ERR_HTTP_HEADERS_SENT";
        throw err;
      }
      sent = true;
      statusCode = code;
    },
    setHeader() {},
    end(chunk?: unknown) {
      payload += String(chunk ?? "");
    },
  };
}

function rawJsonRequest(method: string, url: string, rawBody: string): unknown {
  const stream = Readable.from([Buffer.from(rawBody, "utf8")]);
  return Object.assign(stream, {
    method,
    url,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(rawBody)),
    },
  });
}

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const run = cleanup.pop()!;
    try {
      await run();
    } catch {
      /* cleanup best effort */
    }
  }
});

async function setupRuntime(): Promise<{
  handle: SuperfishRuntimeHandle;
  projectKey: string;
  krId: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), "sf-kr-delete-malformed-"));
  const handle = applyForTest(createFakeHostContext(), {
    dataDir: dir,
    aiWorkerEnabled: false,
    allowUnauthenticatedLocalOwner: false,
    factoryPresetOnBoot: false,
    stationRelayOnBoot: false,
    corpusBackfillOnBoot: false,
  });
  cleanup.push(async () => {
    try {
      await handle.disposeAsync();
    } catch {
      /* ignore */
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* ignore */
    }
  });
  const proj = handle.engine.createProject({ name: "KR 畸形 DELETE 回归", type: "code" }, "owner");
  expect(proj.ok).toBe(true);
  if (!proj.ok) throw new Error("createProject failed");
  const projectKey = proj.data.key;
  const created = handle.engine.createKeyResult({
    projectKey,
    title: "不能被畸形请求退役的 KR",
    deliverable: "可核验交付物",
    visibleOutcome: "可见结果",
    acceptance: "Owner 验收",
    requiredKinds: ["link"],
    actorId: "owner",
    humanApprovalVerified: true,
  });
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("createKeyResult failed");
  return { handle, projectKey, krId: created.data.krId };
}

function expectKrUntouched(handle: SuperfishRuntimeHandle, krId: string, beforeLifecycle: string): void {
  const after = handle.engine.getKeyResult(krId);
  expect(after.ok).toBe(true);
  if (!after.ok) return;
  expect(after.data.lifecycle).toBe(beforeLifecycle);
  expect(after.data.lifecycle).not.toBe("retired");
}

describe("R-08 DELETE /projects/:key/key-results/:krId 畸形 JSON 回归", () => {
  it("严格 mock 二次 writeHead 抛 ERR_HTTP_HEADERS_SENT：畸形 JSON 只回 400 一次，不退役 KR、不产生退役审计", async () => {
    const { handle, projectKey, krId } = await setupRuntime();
    const beforeKr = handle.engine.getKeyResult(krId);
    expect(beforeKr.ok).toBe(true);
    if (!beforeKr.ok) return;
    const beforeLifecycle = beforeKr.data.lifecycle;
    const beforeAudits = handle.engine.listAudits(1000);
    expect(beforeAudits.ok).toBe(true);
    if (!beforeAudits.ok) return;

    const url = `${API_PREFIX}/projects/${projectKey}/key-results/${krId}`;
    const res = createStrictResponse();
    await expect(
      handle.panelHandler(rawJsonRequest("DELETE", url, "{not-json") as never, res as never, OWNER_PEER as never),
    ).resolves.toBeUndefined();

    expect(res.writeHeadCalls).toBe(1);
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.payload) as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("INVALID_JSON");
    expectKrUntouched(handle, krId, beforeLifecycle);

    const afterAudits = handle.engine.listAudits(1000);
    expect(afterAudits.ok).toBe(true);
    if (afterAudits.ok) expect(afterAudits.data.length).toBe(beforeAudits.data.length);

    // 同路径超 1 MiB 也走同一早退：413 一次响应，KR 仍未被退役。
    const oversize = `{"note":"${"x".repeat(1024 * 1024 + 32)}"}`;
    const resOver = createStrictResponse();
    await expect(
      handle.panelHandler(rawJsonRequest("DELETE", url, oversize) as never, resOver as never, OWNER_PEER as never),
    ).resolves.toBeUndefined();
    expect(resOver.writeHeadCalls).toBe(1);
    expect(resOver.statusCode).toBe(413);
    expectKrUntouched(handle, krId, beforeLifecycle);
    const afterOverAudits = handle.engine.listAudits(1000);
    if (afterOverAudits.ok) expect(afterOverAudits.data.length).toBe(beforeAudits.data.length);
  }, 45_000);

  it("真实 Node http.Server：畸形 JSON 回 400、无未处理拒绝/二次写头，KR 仍可用", async () => {
    const { handle, projectKey, krId } = await setupRuntime();
    const beforeKr = handle.engine.getKeyResult(krId);
    expect(beforeKr.ok).toBe(true);
    if (!beforeKr.ok) return;
    const beforeLifecycle = beforeKr.data.lifecycle;

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown): void => {
      unhandled.push(err);
    };
    process.on("unhandledRejection", onUnhandled);
    const server = createServer((req, res) => {
      void handle.panelHandler(req, res, OWNER_PEER as never);
    });
    cleanup.push(async () => {
      process.off("unhandledRejection", onUnhandled);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    try {
      const port = (server.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}${API_PREFIX}/projects/${projectKey}/key-results/${krId}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      });
      expect(response.status).toBe(400);
      const body = await response.json() as { ok: boolean; error: { code: string } };
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe("INVALID_JSON");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
      expectKrUntouched(handle, krId, beforeLifecycle);

      // 正常 DELETE（JSON 对象）仍能退役 KR：修复未误伤合法路径。
      const okRes = await fetch(`http://127.0.0.1:${port}${API_PREFIX}/projects/${projectKey}/key-results/${krId}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note: "Owner 确认退役" }),
      });
      expect(okRes.status).toBe(200);
      const retired = handle.engine.getKeyResult(krId);
      expect(retired.ok).toBe(true);
      if (retired.ok) expect(retired.data.lifecycle).toBe("retired");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 45_000);
});
