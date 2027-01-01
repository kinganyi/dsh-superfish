/**
 * Shared fixture for onboarding memory-intake tests. Uses isolated temp dirs only.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SqliteStorage } from "../../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../../src/domain/engine.ts";
import { createDirectoryGrants } from "../../src/app/onboarding/ingest-directory.ts";
import { createOnboardingPhase1MemoryRoute } from "../../src/host/routes/onboarding-phase1-memory.ts";
import { createRouteContext, type RouteContext } from "../../src/host/route-helpers.ts";
import { MemoryIntakeService } from "../../src/app/onboarding/memory-intake/index.ts";
import type {
  MemoryIntakeModelPort,
  MemoryIntakeModelResult,
  MemoryIntakeRunStatus,
} from "../../src/app/onboarding/memory-intake/index.ts";

const cleanups: Array<() => void> = [];

export function registerCleanup(fn: () => void): void {
  cleanups.push(fn);
}

export function runCleanups(): void {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
}

export interface ModelPreset {
  readonly summary?: string;
  readonly tags?: readonly string[];
  readonly relations?: readonly string[];
  readonly title?: string;
  readonly kind?: "article" | "messy";
}

export interface ModelState {
  fail: boolean;
  readonly presets: Record<string, ModelPreset>;
}

export interface FixtureOptions {
  readonly files: Record<string, string>;
  readonly rootName?: string;
  readonly autoStart?: boolean;
  /** undefined = working fake port; null = no model port; {fail:true} = failing port. */
  readonly model?: { readonly fail?: boolean; readonly presets?: Record<string, ModelPreset> } | null;
  readonly ctx?: Record<string, unknown>;
  readonly dataDir?: string;
}

export interface Fixture {
  readonly dir: string;
  readonly dataDir: string;
  readonly root: string;
  readonly handle: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
  readonly grants: ReturnType<typeof createDirectoryGrants>;
  readonly modelCalls: string[];
  readonly modelState: ModelState;
  readonly modelPort: MemoryIntakeModelPort | null;
  readonly handler: (rctx: RouteContext) => Promise<boolean>;
  readonly deps: Record<string, unknown>;
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

export function createFixture(options: FixtureOptions): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "sf-mi-"));
  const dataDir = options.dataDir ?? join(dir, "data");
  const root = join(dir, options.rootName ?? "装修资料");
  mkdirSync(root, { recursive: true });
  writeFiles(root, options.files);
  const storage = SqliteStorage.open({ dataDir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  const grants = createDirectoryGrants();
  const handle = grants.grant(root);
  const modelCalls: string[] = [];
  const modelState: ModelState = { fail: options.model?.fail === true, presets: { ...(options.model?.presets ?? {}) } };
  let modelPort: MemoryIntakeModelPort | null;
  if (options.model === null) {
    modelPort = null;
  } else {
    modelPort = {
      label: "dsh-official/test-model",
      async classify(request): Promise<MemoryIntakeModelResult> {
        modelCalls.push(request.fileName);
        if (modelState.fail) return { ok: false, error: "模型不可用（测试注入）", modelLabel: "dsh-official/test-model" };
        const preset = modelState.presets[request.fileName];
        const lines = request.content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const firstLine = lines.find((l) => !l.startsWith("#") && !l.includes(":")) ?? lines[0] ?? request.content.slice(0, 30);
        return {
          ok: true,
          summary: preset?.summary ?? `AI 摘要：${firstLine.slice(0, 36)}`,
          tags: preset?.tags ?? ["AI标签"],
          relations: preset?.relations ?? [],
          ...(preset?.title ? { title: preset.title } : {}),
          ...(preset?.kind ? { kind: preset.kind } : {}),
          modelLabel: "dsh-official/test-model",
          usageTokens: 123,
        };
      },
    };
  }
  const handler = createOnboardingPhase1MemoryRoute({
    directoryGrants: grants,
    autoStart: options.autoStart !== false,
    pollMs: 5,
    modelPort,
  });
  const deps: Record<string, unknown> = {
    engine,
    controlDb: storage.controlDb,
    memoryDb: storage.memoryDb,
    dataDir,
    ctx: options.ctx ?? {},
    outbox: {},
    prefix: "/superfish/api",
  };
  registerCleanup(() => { try { storage.close(); } catch { /* ignore */ } });
  registerCleanup(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 20 }); } catch { /* ignore */ } });
  return { dir, dataDir, root, handle, storage, engine, grants, modelCalls, modelState, modelPort, handler, deps };
}

/** Construct the service directly for deterministic pause/resume and AnalysisRunner tests. */
export function createIntakeService(
  fixture: Fixture,
  options: {
    readonly autoStart?: boolean;
    readonly analysisRunner?: unknown;
    readonly modelPort?: MemoryIntakeModelPort | null;
  } = {},
): MemoryIntakeService {
  return new MemoryIntakeService({
    controlDb: fixture.storage.controlDb,
    memoryDb: fixture.storage.memoryDb,
    dataDir: fixture.dataDir,
    engine: fixture.engine,
    directoryHandles: fixture.grants.handles,
    modelPort: options.modelPort !== undefined ? options.modelPort : fixture.modelPort,
    ...(options.analysisRunner !== undefined ? { analysisRunner: options.analysisRunner as never } : {}),
    autoStart: options.autoStart === true,
  });
}

export interface CallResult {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
  readonly text: string;
}

export async function callRoute(
  fixture: Fixture,
  method: string,
  pathWithQuery: string,
  body?: unknown,
  owner = true,
): Promise<CallResult> {
  const parsed = new URL("http://127.0.0.1" + pathWithQuery);
  const out = { status: 0, body: null as Record<string, unknown> | null, text: "" };
  const res: Record<string, unknown> = {
    destroyed: false,
    writableEnded: false,
    writeHead(status: number) { out.status = status; return this; },
    setHeader() { return this; },
    end(payload: unknown) {
      out.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { out.body = JSON.parse(out.text) as Record<string, unknown>; } catch { out.body = null; }
      (this as { writableEnded: boolean }).writableEnded = true;
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  const peer = owner
    ? { principal: { kind: "owner", id: "owner-mi-test" } }
    : { principal: { kind: "pet", id: "pet-mi-test" } };
  const req = { method, body, headers: {}, on() { return this; }, removeListener() { return this; } };
  const rctx = createRouteContext({
    req: req as never,
    res: res as never,
    peer,
    method,
    subpath: parsed.pathname,
    seg: parsed.pathname.split("/").filter(Boolean),
    sp: parsed.searchParams,
    isOwner: owner,
    startedMs: Date.now(),
    deps: fixture.deps as never,
  });
  const handled = await fixture.handler(rctx);
  if (!handled) throw new Error(`unhandled route ${method} ${pathWithQuery}`);
  return out;
}

export function dataOf<T>(res: CallResult): T {
  const body = res.body ?? {};
  return body["data"] as T;
}

export function errorCodeOf(res: CallResult): string {
  const err = (res.body ?? {})["error"] as Record<string, unknown> | null | undefined;
  return String(err?.["code"] ?? "");
}

export async function waitStatus(
  fixture: Fixture,
  runId: string,
  statuses: readonly string[],
  timeoutMs = 8000,
): Promise<MemoryIntakeRunStatus> {
  const started = Date.now();
  let last = "";
  while (Date.now() - started < timeoutMs) {
    const res = await callRoute(fixture, "GET", `/onboarding/phase1/memory/runs/status?runId=${encodeURIComponent(runId)}`);
    if (res.status === 200) {
      const status = dataOf<MemoryIntakeRunStatus>(res);
      last = status.status;
      if (statuses.includes(status.status)) return status;
    } else {
      last = `http ${String(res.status)} ${errorCodeOf(res)}`;
    }
    await new Promise((r) => setTimeout(r, 12));
  }
  throw new Error(`timeout waiting for ${statuses.join("/")} (last=${last})`);
}

export async function startRun(
  fixture: Fixture,
  input: { readonly allowAiAnalysis?: boolean; readonly clientRequestId?: string; readonly directoryName?: string } = {},
): Promise<CallResult> {
  return callRoute(fixture, "POST", "/onboarding/phase1/memory/runs/start", {
    directoryName: input.directoryName ?? fixture.handle,
    allowAiAnalysis: input.allowAiAnalysis === true,
    ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
  });
}

export interface HttpServerHandle {
  readonly port: number;
  close(): Promise<void>;
}

/** Real loopback HTTP server so `readVerifiedOwnerContext` (real transport) can brand the request. */
export async function startHttpServer(fixture: Fixture): Promise<HttpServerHandle> {
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const method = (req.method ?? "GET").toUpperCase();
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsedBody: unknown = {};
        if (raw.trim()) {
          try { parsedBody = JSON.parse(raw); } catch { parsedBody = {}; }
        }
        (req as unknown as { body?: unknown }).body = parsedBody;
        const rctx = createRouteContext({
          req,
          res,
          peer: { principal: { kind: "owner" } },
          method,
          subpath: url.pathname,
          seg: url.pathname.split("/").filter(Boolean),
          sp: url.searchParams,
          isOwner: true,
          startedMs: Date.now(),
          deps: fixture.deps as never,
        });
        const handled = await fixture.handler(rctx);
        if (!handled) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, data: null, error: { code: "NOT_FOUND", message: "unhandled" } }));
        }
      } catch {
        try { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); } catch { /* ignore */ }
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const close = (): Promise<void> => new Promise<void>((resolve) => { server.close(() => resolve()); });
  registerCleanup(() => { try { server.close(); } catch { /* ignore */ } });
  return { port, close };
}

export async function httpJson(
  port: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<CallResult> {
  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { parsed = null; }
  return { status: res.status, body: parsed, text };
}
