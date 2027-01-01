/**
 * Offline transport tests for the remote SSH bridge and loopback tunnel.
 *
 * Only synthetic fixtures, local loopback listeners and fake ssh spawns are used. The official
 * DSH BrowserAuth module is loaded read-only from DSH_SOURCE to exercise the real token-to-cookie
 * exchange and cookie admission; no real SSH, account, credential file, or production port is
 * touched.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  RemoteBridgeCallError,
  SshTunnelCallError,
  SshTunnelLoginError,
  buildRemoteRunnerScript,
  createBridgeSessionForChild,
  createRemoteSshLinkDriver,
  startSshLocalTunnel,
} from "../src/host/adapters/agent-link-remote-ssh.ts";
import {
  buildRemoteDriverFactoryMjs,
  defaultRemoteTunnelFactory,
  remoteBridgeKeyOf,
} from "../src/host/adapters/agent-link-remote-factory.ts";
import { buildOpenSshEnv } from "../src/host/station-ssh.ts";
import type { LinkCapabilities, LinkScope, LinkTarget } from "../src/shared/agent-link.ts";

const DSH_SOURCE = process.env.DSH_SOURCE;
if (!DSH_SOURCE) throw new Error("DSH_SOURCE environment variable is required for remote transport tests");
if (!existsSync(DSH_SOURCE)) throw new Error(`DSH_SOURCE path does not exist: ${DSH_SOURCE}`);

const TARGET = { nodeId: "node-synthetic", host: "127.0.0.1", sshUser: "probe-user", port: 2222 };
const TUNNEL_TOKEN = "synthetic-bridge-bearer-value";
const WEB_LAUNCH_TOKEN = "synthetic-web-launch-token-value";
const SESSION_TOKEN = "synthetic-session-token";
const SCOPE: LinkScope = {
  app: "codex",
  deviceId: "dev-remote-synthetic",
  profileId: "prof-synthetic",
  workspace: "D:/remote/synthetic-ws",
};
const CAPS: LinkCapabilities = {
  tiers: { sidebar: "available", background: "available", task: "unsupported", connector: "unsupported" },
  create: true,
  resume: true,
  context: true,
  observe: true,
};

let testRoot = "";
const caseDirs: string[] = [];
const trackedServers = new Set<HttpServer>();
const trackedChildren = new Set<ChildProcess>();

function makeCaseDir(): string {
  const dir = mkdtempSync(join(testRoot, "case-"));
  caseDirs.push(dir);
  return dir;
}

function sanitizedChildEnv(): NodeJS.ProcessEnv {
  const env = buildOpenSshEnv(process.env);
  for (const key of Object.keys(env)) {
    if (/^AGENT_?LINK/i.test(key)) delete env[key];
  }
  return env;
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolveWait) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = (): void => {
      if (timer) clearTimeout(timer);
      child.removeListener("exit", done);
      resolveWait();
    };
    child.once("exit", done);
    timer = setTimeout(() => {
      child.removeListener("exit", done);
      resolveWait();
    }, timeoutMs);
    timer.unref?.();
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await delay(5);
  }
}

function readJsonLines(path: string): Array<Record<string, any>> {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8").trim();
  if (raw.length === 0) return [];
  return raw.split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, any>);
}

function spyConsole(): { logs: string[]; restore: () => void } {
  const logs: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((value) => String(value)).join(" "));
    }),
  );
  return {
    logs,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

beforeAll(() => {
  testRoot = mkdtempSync(join(tmpdir(), "sf-link-transport-test-"));
});

afterEach(async () => {
  for (const child of trackedChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  }
  await Promise.all(Array.from(trackedChildren).map((child) => waitForChildExit(child, 1200)));
  trackedChildren.clear();
  const serversToClose = Array.from(trackedServers);
  trackedServers.clear();
  await Promise.all(
    serversToClose.map(async (server) => {
      try {
        server.closeAllConnections();
      } catch {
        /* ignore */
      }
      await new Promise<void>((resolveClose) => {
        try {
          server.close(() => resolveClose());
        } catch {
          resolveClose();
        }
      });
    }),
  );
  for (const dir of caseDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* own temp fixture only */
    }
  }
});

afterAll(() => {
  try {
    rmSync(testRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Real DSH official BrowserAuth (read-only from DSH_SOURCE)                                 */
/* ----------------------------------------------------------------------------------------- */

interface BrowserAuthLike {
  authorizeIndex(req: IncomingMessage, res: ServerResponse, secure?: boolean): boolean | Promise<boolean>;
  authenticateBrowser(req: IncomingMessage, secure?: boolean): unknown;
  authenticatedUrl(baseUrl: string): string;
}

interface BrowserAuthModule {
  readonly BrowserAuth: {
    create(owner: object, credentials: unknown, maxAgeDays: number): Promise<BrowserAuthLike>;
  };
}

let browserAuthModule: BrowserAuthModule | null = null;

beforeAll(async () => {
  const moduleUrl = pathToFileURL(join(DSH_SOURCE, "packages/host/authentication-token/lib/types/browser-auth.js")).href;
  browserAuthModule = (await import(/* @vite-ignore */ moduleUrl)) as BrowserAuthModule;
  if (typeof browserAuthModule.BrowserAuth?.create !== "function") {
    throw new Error("DSH_SOURCE did not expose the official BrowserAuth implementation");
  }
});

async function createRealOfficialAuth(): Promise<BrowserAuthLike> {
  if (!browserAuthModule) throw new Error("BrowserAuth module not loaded");
  const records = new Map<string, unknown>();
  const credentials = {
    async modifyRecord(key: string, update: (current: unknown) => Promise<unknown> | unknown): Promise<unknown> {
      const current = records.get(key);
      const next = await update(current);
      const result = next === undefined ? current : next;
      if (result !== undefined) records.set(key, result);
      return result;
    },
  };
  return await browserAuthModule.BrowserAuth.create({}, credentials, 30);
}

/* ----------------------------------------------------------------------------------------- */
/* Loopback HTTP fixtures                                                                    */
/* ----------------------------------------------------------------------------------------- */

interface RecordedHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly cookie?: string;
  readonly host?: string;
  readonly hasTokenQuery: boolean;
  readonly tokenQueryCount: number;
}

interface ScriptedServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly hits: RecordedHttpRequest[];
}

const FIXTURE_PORT_MIN = 20_000;
const FIXTURE_PORT_MAX = 40_000;
const FIXTURE_PORT_SPAN = FIXTURE_PORT_MAX - FIXTURE_PORT_MIN + 1;
const FIXTURE_BIND_MAX_ATTEMPTS = 512;
const boundFixturePorts = new Set<number>();
let fixturePortCursor = (process.pid * 7919) % FIXTURE_PORT_SPAN;

function nextFixturePortCandidate(): number {
  const port = FIXTURE_PORT_MIN + (fixturePortCursor % FIXTURE_PORT_SPAN);
  fixturePortCursor = (fixturePortCursor + 1) % FIXTURE_PORT_SPAN;
  return port;
}

async function startScriptedServer(
  handler: (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>,
): Promise<ScriptedServer> {
  const hits: RecordedHttpRequest[] = [];
  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    // Keep-alive sockets pooled by global fetch/undici can outlive a closed fixture and be
    // mistaken for a new server when a loopback port is reassigned. Close every response
    // connection so no pooled socket is ever reused across servers or tests.
    res.shouldKeepAlive = false;
    res.setHeader("Connection", "close");
    const url = new URL(req.url ?? "/", "http://dsh.invalid");
    hits.push({
      method: req.method ?? "",
      path: url.pathname,
      hasTokenQuery: url.searchParams.has("token"),
      tokenQueryCount: url.searchParams.getAll("token").length,
      ...(typeof req.headers.authorization === "string" ? { authorization: req.headers.authorization } : {}),
      ...(typeof req.headers.cookie === "string" ? { cookie: req.headers.cookie } : {}),
      ...(typeof req.headers.host === "string" ? { host: req.headers.host } : {}),
    });
    Promise.resolve(handler(req, res, url)).catch(() => {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    });
  };

  // Keep fixture listen ports outside the OS dynamic ephemeral range (1024-15000 here) so they
  // never collide with outbound client source ports or TIME_WAIT entries. Only EADDRINUSE on
  // fixture bind moves to the next candidate port; every other bind error fails loudly.
  let lastBindError: unknown = null;
  for (let attempt = 0; attempt < FIXTURE_BIND_MAX_ATTEMPTS; attempt += 1) {
    const candidatePort = nextFixturePortCandidate();
    if (boundFixturePorts.has(candidatePort)) continue;
    const server = createHttpServer(onRequest);
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        const onError = (error: NodeJS.ErrnoException): void => {
          server.removeListener("listening", onListening);
          rejectListen(error);
        };
        const onListening = (): void => {
          server.removeListener("error", onError);
          resolveListen();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(candidatePort, "127.0.0.1");
      });
    } catch (error) {
      try {
        server.close(() => {});
      } catch {
        /* ignore */
      }
      if ((error as NodeJS.ErrnoException | null)?.code === "EADDRINUSE") {
        lastBindError = error;
        continue;
      }
      throw error;
    }
    const address = server.address();
    if (address === null || typeof address === "string" || address.port !== candidatePort) {
      try {
        server.closeAllConnections();
        server.close(() => {});
      } catch {
        /* ignore */
      }
      throw new Error(`loopback fixture port mismatch: expected ${candidatePort}, got ${JSON.stringify(address)}`);
    }
    boundFixturePorts.add(candidatePort);
    trackedServers.add(server);
    return { port: address.port, baseUrl: `http://127.0.0.1:${address.port}`, hits };
  }
  throw new Error(
    `failed to bind loopback fixture in ${FIXTURE_PORT_MIN}-${FIXTURE_PORT_MAX}: ${String(lastBindError)}`,
  );
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface OfficialDshServer extends ScriptedServer {
  readonly auth: BrowserAuthLike;
  readonly launchToken: string;
  readonly bridgeToken: string;
  readonly loginRequests: number;
  readonly businessHits: number;
  reset(): void;
}

async function startOfficialDshServer(options: {
  readonly bridgeToken?: string;
  readonly requireCookie?: boolean;
  readonly requireBearer?: boolean;
} = {}): Promise<OfficialDshServer> {
  const auth = await createRealOfficialAuth();
  const bridgeToken = options.bridgeToken ?? TUNNEL_TOKEN;
  const requireCookie = options.requireCookie !== false;
  const requireBearer = options.requireBearer !== false;
  let loginRequests = 0;
  let businessHits = 0;
  const server = await startScriptedServer(async (req, res, url) => {
    if (url.pathname === "/" && url.searchParams.has("token")) {
      loginRequests += 1;
      await auth.authorizeIndex(req, res, false);
      return;
    }
    if (url.pathname === "/superfish/api/agent-links/bridge-rpc") {
      let authorized = true;
      if (requireCookie) {
        let admitted: unknown;
        try {
          admitted = auth.authenticateBrowser(req, false);
        } catch {
          admitted = undefined;
        }
        if (!admitted) authorized = false;
      }
      if (requireBearer) {
        const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
        if (authorization !== `Bearer ${bridgeToken}`) authorized = false;
      }
      if (!authorized) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED" } }));
        return;
      }
      businessHits += 1;
      const raw = await readRequestBody(req);
      let body: Record<string, unknown> | null = null;
      try {
        body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, data: { op: body && typeof body.op === "string" ? body.op : null, method: req.method } }));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  const launchUrl = auth.authenticatedUrl(`${server.baseUrl}/`);
  const launchToken = new URL(launchUrl).searchParams.get("token") ?? "";
  return {
    port: server.port,
    baseUrl: server.baseUrl,
    hits: server.hits,
    auth,
    launchToken,
    bridgeToken,
    get loginRequests() {
      return loginRequests;
    },
    get businessHits() {
      return businessHits;
    },
    reset() {
      loginRequests = 0;
      businessHits = 0;
      server.hits.length = 0;
    },
  };
}

function setCookiesOf(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  return typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
}

function dshCookieName(authority: string): string {
  return `dsh-auth-${createHash("sha256").update(authority).digest("base64url")}`;
}

function craftCookie(options: {
  readonly authority: string;
  readonly name?: string;
  readonly issuedAt?: number;
  readonly expiresAt?: number;
  readonly version?: 1 | 2;
  readonly attributes?: string;
}): { readonly pair: string; readonly setCookie: string } {
  const now = Date.now();
  const issuedAt = options.issuedAt ?? now;
  const expiresAt = options.expiresAt ?? now + 60_000;
  const payload = options.version === 2
    ? { version: 2, authority: options.authority, issuedAt, expiresAt, id: "api-peer-synthetic" }
    : {
      version: 1,
      deviceKind: "unknown",
      nonce: Buffer.alloc(16, 3).toString("base64url"),
      authority: options.authority,
      issuedAt,
      expiresAt,
    };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = Buffer.alloc(32, 9).toString("base64url");
  const value = `v${payload.version}.${body}.${signature}`;
  const name = options.name ?? dshCookieName(options.authority);
  return {
    pair: `${name}=${value}`,
    setCookie: `${name}=${value}; ${options.attributes ?? "Max-Age=3600; Path=/; HttpOnly; SameSite=Strict"}`,
  };
}

/* ----------------------------------------------------------------------------------------- */
/* Fake SSH tunnel child                                                                     */
/* ----------------------------------------------------------------------------------------- */

function createFakeTunnelSpawn() {
  const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
  const children: Array<{ killCount: () => number }> = [];
  const spawnImpl = ((command: string, args: string[], options: Record<string, unknown>) => {
    const base = basename(command).toLowerCase();
    if (base === "taskkill.exe" || base === "taskkill") {
      const killer = new EventEmitter() as EventEmitter & Record<string, unknown>;
      killer.kill = () => true;
      setImmediate(() => killer.emit("exit", 0, null));
      return killer as unknown as ChildProcess;
    }
    calls.push({ command, args: [...args], options });
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const stderr = new PassThrough();
    let kills = 0;
    let exited = false;
    child.pid = 960000 + calls.length;
    child.stderr = stderr;
    child.kill = () => {
      kills += 1;
      if (!exited) {
        exited = true;
        setImmediate(() => {
          child.emit("exit", null, "SIGTERM");
          child.emit("close", null, "SIGTERM");
        });
      }
      return true;
    };
    children.push({ killCount: () => kills });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  return { spawnImpl, calls, children };
}

/* ----------------------------------------------------------------------------------------- */
/* 1. Official login exchange and dual-credential boundary                                   */
/* ----------------------------------------------------------------------------------------- */

describe("轨二隧道官方登录交换与双凭据边界", () => {
  it("真实 DSH 认证对照：缺任一凭据或混淆 Cookie 均拒绝，桥 Bearer 不能充当登录令牌", async () => {
    const official = await startOfficialDshServer({ requireCookie: true, requireBearer: true });
    const businessUrl = `${official.baseUrl}/superfish/api/agent-links/bridge-rpc`;
    const post = (headers: Record<string, string>): Promise<Response> =>
      fetch(businessUrl, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ op: "checkWorkspace" }),
        redirect: "error",
      });

    const wrongTokenUrl = new URL("/", `${official.baseUrl}/`);
    wrongTokenUrl.searchParams.set("token", TUNNEL_TOKEN);
    const wrongExchange = await fetch(wrongTokenUrl, { redirect: "manual" });
    expect(wrongExchange.status).toBe(401);
    await wrongExchange.body?.cancel();

    const bearerOnly = await post({ Authorization: `Bearer ${TUNNEL_TOKEN}` });
    expect(bearerOnly.status).toBe(401);
    await bearerOnly.body?.cancel();

    const loginUrl = new URL(official.auth.authenticatedUrl(`${official.baseUrl}/`));
    const login = await fetch(loginUrl, { redirect: "manual" });
    expect(login.status).toBe(303);
    expect(login.headers.get("location")).toBe("./");
    const setCookies = setCookiesOf(login);
    expect(setCookies).toHaveLength(1);
    const cookiePair = (setCookies[0] as string).split(";", 1)[0] as string;
    expect(cookiePair.startsWith(`${dshCookieName(`127.0.0.1:${official.port}`)}=v1.`)).toBe(true);
    await login.body?.cancel();

    const cookieOnly = await post({ Cookie: cookiePair });
    expect(cookieOnly.status).toBe(401);
    await cookieOnly.body?.cancel();

    const both = await post({ Cookie: cookiePair, Authorization: `Bearer ${TUNNEL_TOKEN}` });
    expect(both.status).toBe(200);
    expect((await both.json() as { ok: boolean }).ok).toBe(true);

    const other = await startOfficialDshServer({ requireCookie: true, requireBearer: true });
    const otherLoginUrl = new URL(other.auth.authenticatedUrl(`${other.baseUrl}/`));
    const otherLogin = await fetch(otherLoginUrl, { redirect: "manual" });
    expect(otherLogin.status).toBe(303);
    const otherCookiePair = (setCookiesOf(otherLogin)[0] as string).split(";", 1)[0] as string;
    await otherLogin.body?.cancel();

    const confused = await post({ Cookie: otherCookiePair, Authorization: `Bearer ${TUNNEL_TOKEN}` });
    expect(confused.status).toBe(401);
    await confused.body?.cancel();
  });

  it("默认工厂贯穿 webLaunchToken：同源换 Cookie 与桥 Bearer 分开，Legacy 模式仍只带 Bearer", async () => {
    const official = await startOfficialDshServer({ requireCookie: true, requireBearer: true });
    const fake = createFakeTunnelSpawn();
    const tunnel = await defaultRemoteTunnelFactory(
      {
        target: TARGET,
        remotePort: 17000,
        token: TUNNEL_TOKEN,
        webLaunchToken: official.launchToken,
      },
      {
        spawnImpl: fake.spawnImpl,
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        localPort: official.port,
        localConnectTimeoutMs: 3000,
        webLoginTimeoutMs: 2000,
      },
    );
    try {
      expect(tunnel.baseUrl).toBe(official.baseUrl);
      expect(tunnel.baseUrl).not.toContain("token");
      expect(tunnel.baseUrl).not.toContain("?");
      expect(fake.calls).toHaveLength(1);
      const call = fake.calls[0]!;
      expect(JSON.stringify(call.args)).not.toContain(official.launchToken);
      expect(JSON.stringify(call.args)).not.toContain(TUNNEL_TOKEN);
      expect(JSON.stringify(call.options.env)).not.toContain(official.launchToken);
      expect(JSON.stringify(call.options.env)).not.toContain(TUNNEL_TOKEN);
      expect(official.loginRequests).toBe(1);
      const exchange = official.hits.find((hit) => hit.path === "/");
      expect(exchange?.hasTokenQuery).toBe(true);
      expect(exchange?.tokenQueryCount).toBe(1);
      expect(exchange?.authorization).toBeUndefined();
      expect(exchange?.cookie).toBeUndefined();
      expect(exchange?.host).toBe(`127.0.0.1:${official.port}`);

      const response = await tunnel.callJson<{ ok: boolean; data: { op: string; method: string } }>(
        "/superfish/api/agent-links/bridge-rpc",
        { op: "ping" },
      );
      expect(response).toEqual({ ok: true, data: { op: "ping", method: "POST" } });
      expect(official.loginRequests).toBe(1);
      expect(official.businessHits).toBe(1);
      const business = official.hits.find((hit) => hit.path === "/superfish/api/agent-links/bridge-rpc");
      expect(business?.authorization).toBe(`Bearer ${TUNNEL_TOKEN}`);
      const cookie = business?.cookie ?? "";
      expect(cookie.startsWith(`${dshCookieName(`127.0.0.1:${official.port}`)}=v1.`)).toBe(true);
      expect(cookie).not.toContain(official.launchToken);
      expect(cookie).not.toContain(TUNNEL_TOKEN);
    } finally {
      await tunnel.close();
      await tunnel.close();
      expect(fake.children[0]!.killCount()).toBeGreaterThan(0);
    }

    const legacyServer = await startOfficialDshServer({ requireCookie: false, requireBearer: true });
    const legacyFake = createFakeTunnelSpawn();
    const legacy = await startSshLocalTunnel({
      target: TARGET,
      remotePort: 17000,
      localPort: legacyServer.port,
      token: TUNNEL_TOKEN,
      sshToolPath: "D:\\fake-tools\\ssh.exe",
      spawnImpl: legacyFake.spawnImpl,
      localConnectTimeoutMs: 3000,
    });
    try {
      expect(legacyServer.loginRequests).toBe(0);
      const output = await legacy.callJson<{ ok: boolean }>("/superfish/api/agent-links/bridge-rpc", { op: "ping" });
      expect(output.ok).toBe(true);
      expect(legacyServer.loginRequests).toBe(0);
      const hit = legacyServer.hits.find((entry) => entry.path === "/superfish/api/agent-links/bridge-rpc");
      expect(hit?.authorization).toBe(`Bearer ${TUNNEL_TOKEN}`);
      expect(hit?.cookie).toBeUndefined();
      expect(legacy.baseUrl).not.toContain("token");
    } finally {
      await legacy.close();
    }

    const bearerOnlyFake = createFakeTunnelSpawn();
    const bearerOnly = await startSshLocalTunnel({
      target: TARGET,
      remotePort: 17000,
      localPort: official.port,
      token: TUNNEL_TOKEN,
      sshToolPath: "D:\\fake-tools\\ssh.exe",
      spawnImpl: bearerOnlyFake.spawnImpl,
      localConnectTimeoutMs: 3000,
    });
    try {
      const before = official.businessHits;
      await expect(
        bearerOnly.callJson("/superfish/api/agent-links/bridge-rpc", { op: "ping" }),
      ).rejects.toMatchObject({ status: 401 });
      expect(official.loginRequests).toBe(1);
      expect(official.businessHits).toBe(before);
    } finally {
      await bearerOnly.close();
    }
  });

  it("非法 webLaunchToken 在启动子进程前拒绝，不接受空串或注入字符", async () => {
    const fake = createFakeTunnelSpawn();
    const invalidValues: unknown[] = ["", "has space", "a&b", "a?b", "a#b", "line\nbreak", 123, null];
    for (const value of invalidValues) {
      await expect(
        startSshLocalTunnel({
          target: TARGET,
          remotePort: 17000,
          token: TUNNEL_TOKEN,
          webLaunchToken: value as string,
          sshToolPath: "D:\\fake-tools\\ssh.exe",
          spawnImpl: fake.spawnImpl,
        }),
      ).rejects.toThrow(/webLaunchToken/);
    }
    expect(fake.calls).toHaveLength(0);
  });

  it("子进程环境清除 AGENT_LINK/AGENTLINK 等外部配置，凭据不进入环境", async () => {
    const official = await startOfficialDshServer({ requireCookie: false, requireBearer: true });
    const fake = createFakeTunnelSpawn();
    const polluted: NodeJS.ProcessEnv = {
      ...process.env,
      AGENT_LINK_PROFILE: "D:\\external-profile",
      AGENT_LINK_BROWSER_OUT: "D:\\external-output",
      AGENTLINK_CONFIG: "D:\\external-config",
      DSH_SOURCE: "D:\\external-dsh-runtime",
    };
    const tunnel = await startSshLocalTunnel({
      target: TARGET,
      remotePort: 17000,
      localPort: official.port,
      token: TUNNEL_TOKEN,
      sshToolPath: "D:\\fake-tools\\ssh.exe",
      spawnImpl: fake.spawnImpl,
      localConnectTimeoutMs: 3000,
      env: polluted,
    });
    try {
      const usedEnv = fake.calls[0]!.options.env as Record<string, unknown>;
      for (const key of Object.keys(usedEnv)) {
        expect(/^AGENT_?LINK/i.test(key), key).toBe(false);
      }
      const serializedEnv = JSON.stringify(usedEnv);
      expect(serializedEnv).not.toContain("AGENT_LINK");
      expect(serializedEnv).not.toContain("AGENTLINK");
      expect(serializedEnv).not.toContain("D:\\external-profile");
      expect(serializedEnv).not.toContain("D:\\external-dsh-runtime");
      expect(serializedEnv).not.toContain(TUNNEL_TOKEN);
      expect(serializedEnv).not.toContain(WEB_LAUNCH_TOKEN);
      expect(JSON.stringify(fake.calls[0]!.args)).not.toContain(WEB_LAUNCH_TOKEN);
    } finally {
      await tunnel.close();
    }
  });

  it("登录被拒绝、无响应超时与无效响应均关闭隧道、零业务请求且不泄露令牌或 URL", async () => {
    const rejectedServer = await startScriptedServer((req, res, url) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end(`rejected ${url.searchParams.get("token") ?? ""} ${req.headers.authorization ?? ""}`);
    });
    const rejectedFake = createFakeTunnelSpawn();
    const rejectedLogs = spyConsole();
    let rejected: unknown;
    try {
      await startSshLocalTunnel({
        target: TARGET,
        remotePort: 17000,
        localPort: rejectedServer.port,
        token: TUNNEL_TOKEN,
        webLaunchToken: WEB_LAUNCH_TOKEN,
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        spawnImpl: rejectedFake.spawnImpl,
        localConnectTimeoutMs: 2000,
        webLoginTimeoutMs: 1000,
      });
    } catch (error) {
      rejected = error;
    } finally {
      rejectedLogs.restore();
    }
    expect(rejected).toBeInstanceOf(SshTunnelLoginError);
    expect((rejected as SshTunnelLoginError).code).toBe("WEB_LOGIN_REJECTED");
    expect((rejected as SshTunnelLoginError).status).toBe(401);
    expect((rejected as SshTunnelLoginError).sent).toBe(false);
    expect((rejected as Error).message).not.toContain(WEB_LAUNCH_TOKEN);
    expect((rejected as Error).message).not.toContain(TUNNEL_TOKEN);
    expect((rejected as Error).message).not.toContain("http://");
    expect(String((rejected as Error).stack)).not.toContain(WEB_LAUNCH_TOKEN);
    expect(rejectedLogs.logs.join("\n")).not.toContain(WEB_LAUNCH_TOKEN);
    expect(rejectedLogs.logs.join("\n")).not.toContain("?token=");
    expect(rejectedServer.hits).toHaveLength(1);
    expect(rejectedServer.hits[0]!.path).toBe("/");
    expect(rejectedServer.hits[0]!.tokenQueryCount).toBe(1);
    expect(rejectedFake.children[0]!.killCount()).toBeGreaterThan(0);

    const timeoutServer = await startScriptedServer(() => {
      /* intentionally never respond */
    });
    const timeoutFake = createFakeTunnelSpawn();
    const timeoutStart = Date.now();
    let timedOut: unknown;
    try {
      await startSshLocalTunnel({
        target: TARGET,
        remotePort: 17000,
        localPort: timeoutServer.port,
        token: TUNNEL_TOKEN,
        webLaunchToken: WEB_LAUNCH_TOKEN,
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        spawnImpl: timeoutFake.spawnImpl,
        localConnectTimeoutMs: 2000,
        webLoginTimeoutMs: 120,
      });
    } catch (error) {
      timedOut = error;
    }
    expect(timedOut).toBeInstanceOf(SshTunnelLoginError);
    expect((timedOut as SshTunnelLoginError).code).toBe("WEB_LOGIN_TIMEOUT");
    expect((timedOut as SshTunnelLoginError).sent).toBe(false);
    expect(Date.now() - timeoutStart).toBeLessThan(2500);
    expect(timeoutServer.hits).toHaveLength(1);
    expect(timeoutFake.children[0]!.killCount()).toBeGreaterThan(0);

    const invalidResponseServer = await startScriptedServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>synthetic login page</html>");
    });
    const invalidFake = createFakeTunnelSpawn();
    let invalidResponse: unknown;
    try {
      await startSshLocalTunnel({
        target: TARGET,
        remotePort: 17000,
        localPort: invalidResponseServer.port,
        token: TUNNEL_TOKEN,
        webLaunchToken: WEB_LAUNCH_TOKEN,
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        spawnImpl: invalidFake.spawnImpl,
        localConnectTimeoutMs: 2000,
        webLoginTimeoutMs: 1000,
      });
    } catch (error) {
      invalidResponse = error;
    }
    expect(invalidResponse).toBeInstanceOf(SshTunnelLoginError);
    expect((invalidResponse as SshTunnelLoginError).code).toBe("WEB_LOGIN_FAILED");
    expect((invalidResponse as SshTunnelLoginError).status).toBe(200);
    expect(invalidFake.children[0]!.killCount()).toBeGreaterThan(0);
  });

  it("混淆 Cookie、失效 Cookie 与非浏览器 Cookie 一律失败关闭", async () => {
    type CaseSpec = { readonly label: string; readonly code: string; readonly make: (authority: string, now: number) => Record<string, string | string[]> };
    const cases: CaseSpec[] = [
      {
        label: "其他 authority 的 Cookie",
        code: "WEB_LOGIN_COOKIE_MISMATCH",
        make: (_authority, now) => ({ "Set-Cookie": craftCookie({ authority: "127.0.0.1:1", issuedAt: now - 1000, expiresAt: now + 60_000 }).setCookie }),
      },
      {
        label: "名称被改为当前 authority 但载荷 authority 不符",
        code: "WEB_LOGIN_COOKIE_MISMATCH",
        make: (authority, now) => ({
          "Set-Cookie": craftCookie({
            authority: "127.0.0.1:1",
            name: dshCookieName(authority),
            issuedAt: now - 1000,
            expiresAt: now + 60_000,
          }).setCookie,
        }),
      },
      {
        label: "API operator v2 Cookie 冒充浏览器会话",
        code: "WEB_LOGIN_COOKIE_MISMATCH",
        make: (authority, now) => ({ "Set-Cookie": craftCookie({ authority, version: 2, issuedAt: now - 1000, expiresAt: now + 60_000 }).setCookie }),
      },
      {
        label: "过期 Cookie",
        code: "WEB_LOGIN_EXPIRED",
        make: (authority, now) => ({ "Set-Cookie": craftCookie({ authority, issuedAt: now - 10_000, expiresAt: now - 1_000 }).setCookie }),
      },
      {
        label: "Max-Age 为零的删除 Cookie",
        code: "WEB_LOGIN_EXPIRED",
        make: (authority, now) => ({
          "Set-Cookie": craftCookie({ authority, issuedAt: now, expiresAt: now + 60_000, attributes: "Max-Age=0; Path=/; HttpOnly; SameSite=Strict" }).setCookie,
        }),
      },
      {
        label: "签发时间在未来",
        code: "WEB_LOGIN_COOKIE_INVALID",
        make: (authority, now) => ({ "Set-Cookie": craftCookie({ authority, issuedAt: now + 600_000, expiresAt: now + 1_200_000 }).setCookie }),
      },
      {
        label: "作用路径不是根",
        code: "WEB_LOGIN_COOKIE_INVALID",
        make: (authority, now) => ({
          "Set-Cookie": craftCookie({ authority, issuedAt: now - 1000, expiresAt: now + 60_000, attributes: "Max-Age=3600; Path=/other; HttpOnly; SameSite=Strict" }).setCookie,
        }),
      },
      {
        label: "带跨域 Domain 属性",
        code: "WEB_LOGIN_COOKIE_INVALID",
        make: (authority, now) => ({
          "Set-Cookie": craftCookie({ authority, issuedAt: now - 1000, expiresAt: now + 60_000, attributes: "Max-Age=3600; Path=/; Domain=example.invalid; HttpOnly; SameSite=Strict" }).setCookie,
        }),
      },
      {
        label: "同时返回两个 Cookie",
        code: "WEB_LOGIN_COOKIE_MISMATCH",
        make: (authority, now) => ({
          "Set-Cookie": [
            craftCookie({ authority, issuedAt: now - 1000, expiresAt: now + 60_000 }).setCookie,
            craftCookie({ authority: "127.0.0.1:2", issuedAt: now - 1000, expiresAt: now + 60_000 }).setCookie,
          ],
        }),
      },
      {
        label: "Cookie 值格式损坏",
        code: "WEB_LOGIN_COOKIE_INVALID",
        make: (authority) => ({
          "Set-Cookie": `${dshCookieName(authority)}=not-a-signed-cookie; Max-Age=3600; Path=/; HttpOnly; SameSite=Strict`,
        }),
      },
    ];
    for (const spec of cases) {
      let serverPort = 0;
      const server = await startScriptedServer((_req, res) => {
        const authority = `127.0.0.1:${serverPort}`;
        res.writeHead(303, { Location: "./", ...spec.make(authority, Date.now()) });
        res.end();
      });
      serverPort = server.port;
      const fake = createFakeTunnelSpawn();
      const logs = spyConsole();
      let caught: unknown;
      try {
        await startSshLocalTunnel({
          target: TARGET,
          remotePort: 17000,
          localPort: server.port,
          token: TUNNEL_TOKEN,
          webLaunchToken: WEB_LAUNCH_TOKEN,
          sshToolPath: "D:\\fake-tools\\ssh.exe",
          spawnImpl: fake.spawnImpl,
          localConnectTimeoutMs: 2000,
          webLoginTimeoutMs: 1000,
        });
      } catch (error) {
        caught = error;
      } finally {
        logs.restore();
      }
      expect(caught, spec.label).toBeInstanceOf(SshTunnelLoginError);
      expect((caught as SshTunnelLoginError).code, spec.label).toBe(spec.code);
      expect((caught as SshTunnelLoginError).sent, spec.label).toBe(false);
      expect(server.hits, spec.label).toHaveLength(1);
      expect(server.hits[0]!.path, spec.label).toBe("/");
      expect(fake.children[0]!.killCount(), spec.label).toBeGreaterThan(0);
      expect((caught as Error).message, spec.label).not.toContain(WEB_LAUNCH_TOKEN);
      expect(logs.logs.join("\n"), spec.label).not.toContain(WEB_LAUNCH_TOKEN);
    }
  });

  it("重定向不被跟随：跨域、非根路径、缺失 Location 与非 303 状态均拒绝", async () => {
    const target = await startScriptedServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("must-not-be-reached");
    });
    let serverPort = 0;
    let nextStatus = 303;
    let nextLocation: string | null = "./";
    const server = await startScriptedServer((_req, res) => {
      const authority = `127.0.0.1:${serverPort}`;
      const cookie = craftCookie({ authority });
      const headers: Record<string, string> = {
        "Set-Cookie": cookie.setCookie,
        ...(nextLocation === null ? {} : { Location: nextLocation }),
      };
      res.writeHead(nextStatus, headers);
      res.end();
    });
    serverPort = server.port;
    const attempts: Array<{ readonly status: number; readonly location: string | null }> = [
      { status: 303, location: `${target.baseUrl}/` },
      { status: 303, location: "/other" },
      { status: 303, location: null },
      { status: 303, location: "./?extra=1" },
      { status: 302, location: "./" },
    ];
    for (const attempt of attempts) {
      nextStatus = attempt.status;
      nextLocation = attempt.location;
      const fake = createFakeTunnelSpawn();
      let caught: unknown;
      try {
        await startSshLocalTunnel({
          target: TARGET,
          remotePort: 17000,
          localPort: server.port,
          token: TUNNEL_TOKEN,
          webLaunchToken: WEB_LAUNCH_TOKEN,
          sshToolPath: "D:\\fake-tools\\ssh.exe",
          spawnImpl: fake.spawnImpl,
          localConnectTimeoutMs: 2000,
          webLoginTimeoutMs: 1000,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, `${attempt.status} ${attempt.location ?? "missing"}`).toBeInstanceOf(SshTunnelLoginError);
      expect((caught as SshTunnelLoginError).code).toBe("WEB_LOGIN_REDIRECT");
      expect((caught as SshTunnelLoginError).status).toBe(attempt.status);
      expect(fake.children[0]!.killCount()).toBeGreaterThan(0);
    }
    expect(target.hits).toHaveLength(0);
  });

  it("运行中 Cookie 过期或服务端 401 后拒绝后续业务，不自动重登或重放", async () => {
    let expiryPort = 0;
    let exchangeCount = 0;
    let businessHits = 0;
    const expiryServer = await startScriptedServer((req, res, url) => {
      if (url.pathname === "/" && url.searchParams.has("token")) {
        exchangeCount += 1;
        const authority = `127.0.0.1:${expiryPort}`;
        const now = Date.now();
        const cookie = craftCookie({ authority, issuedAt: now, expiresAt: now + 350 });
        res.writeHead(303, { Location: "./", "Set-Cookie": cookie.setCookie });
        res.end();
        return;
      }
      businessHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    expiryPort = expiryServer.port;
    const expiryFake = createFakeTunnelSpawn();
    const expiryTunnel = await startSshLocalTunnel({
      target: TARGET,
      remotePort: 17000,
      localPort: expiryServer.port,
      token: TUNNEL_TOKEN,
      webLaunchToken: WEB_LAUNCH_TOKEN,
      sshToolPath: "D:\\fake-tools\\ssh.exe",
      spawnImpl: expiryFake.spawnImpl,
      localConnectTimeoutMs: 2000,
      webLoginTimeoutMs: 1000,
    });
    try {
      await delay(430);
      let expired: unknown;
      try {
        await expiryTunnel.callJson("/superfish/api/agent-links/bridge-rpc", { op: "ping" });
      } catch (error) {
        expired = error;
      }
      expect(expired).toBeInstanceOf(SshTunnelLoginError);
      expect((expired as SshTunnelLoginError).code).toBe("WEB_LOGIN_EXPIRED");
      expect((expired as SshTunnelLoginError).sent).toBe(false);
      await expect(
        expiryTunnel.callJson("/superfish/api/agent-links/bridge-rpc", { op: "ping" }),
      ).rejects.toMatchObject({ code: "WEB_LOGIN_EXPIRED", sent: false });
      expect(businessHits).toBe(0);
      expect(exchangeCount).toBe(1);
    } finally {
      await expiryTunnel.close();
      expect(expiryFake.children[0]!.killCount()).toBeGreaterThan(0);
    }

    let rejectPort = 0;
    let rejectExchange = 0;
    let rejectBusiness = 0;
    const rejectServer = await startScriptedServer((req, res, url) => {
      if (url.pathname === "/" && url.searchParams.has("token")) {
        rejectExchange += 1;
        const authority = `127.0.0.1:${rejectPort}`;
        const now = Date.now();
        const cookie = craftCookie({ authority, issuedAt: now, expiresAt: now + 60_000 });
        res.writeHead(303, { Location: "./", "Set-Cookie": cookie.setCookie });
        res.end();
        return;
      }
      rejectBusiness += 1;
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED" } }));
    });
    rejectPort = rejectServer.port;
    const rejectFake = createFakeTunnelSpawn();
    const rejectTunnel = await startSshLocalTunnel({
      target: TARGET,
      remotePort: 17000,
      localPort: rejectServer.port,
      token: TUNNEL_TOKEN,
      webLaunchToken: WEB_LAUNCH_TOKEN,
      sshToolPath: "D:\\fake-tools\\ssh.exe",
      spawnImpl: rejectFake.spawnImpl,
      localConnectTimeoutMs: 2000,
      webLoginTimeoutMs: 1000,
    });
    try {
      let unauthorized: unknown;
      try {
        await rejectTunnel.callJson("/superfish/api/agent-links/bridge-rpc", { op: "ping" });
      } catch (error) {
        unauthorized = error;
      }
      expect(unauthorized).toBeInstanceOf(SshTunnelCallError);
      expect((unauthorized as SshTunnelCallError).status).toBe(401);
      expect((unauthorized as SshTunnelCallError).sent).toBe(true);
      expect(rejectBusiness).toBe(1);
      await expect(
        rejectTunnel.callJson("/superfish/api/agent-links/bridge-rpc", { op: "ping" }),
      ).rejects.toMatchObject({ code: "TUNNEL_AUTH_REJECTED", sent: false });
      await expect(
        rejectTunnel.callJson("/superfish/api/agent-links/bridge-rpc", { op: "ping" }),
      ).rejects.toMatchObject({ code: "TUNNEL_AUTH_REJECTED", sent: false });
      expect(rejectBusiness).toBe(1);
      expect(rejectExchange).toBe(1);
    } finally {
      await rejectTunnel.close();
      expect(rejectFake.children[0]!.killCount()).toBeGreaterThan(0);
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 2. Write callback, backpressure, abort, and definite pre-write rejection                  */
/* ----------------------------------------------------------------------------------------- */

function createControlledWriteChild(mode: "delay" | "backpressure" | "async-error" | "sync-error") {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const record = {
    chunks: [] as string[],
    callbacks: [] as Array<(error?: Error | null) => void>,
    writeCalls: 0,
  };
  if (mode === "sync-error") {
    (stdin as unknown as { write: (...args: unknown[]) => boolean }).write = () => {
      record.writeCalls += 1;
      throw new Error("synthetic-sync-write-failure");
    };
  } else if (mode === "async-error") {
    (stdin as unknown as { write: (chunk: string, encoding: string, callback: (error?: Error | null) => void) => boolean }).write = (chunk, _encoding, callback) => {
      record.writeCalls += 1;
      record.chunks.push(String(chunk));
      setTimeout(() => callback(new Error("synthetic-async-write-failure")), 15);
      return true;
    };
  } else {
    (stdin as unknown as { write: (chunk: string, encoding: string, callback: (error?: Error | null) => void) => boolean }).write = (chunk, _encoding, callback) => {
      record.writeCalls += 1;
      record.chunks.push(String(chunk));
      record.callbacks.push(callback);
      return mode !== "backpressure";
    };
  }
  let exited = false;
  child.pid = 972001;
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = () => {
    if (!exited) {
      exited = true;
      setImmediate(() => {
        child.emit("exit", null, "SIGTERM");
        child.emit("close", null, "SIGTERM");
      });
    }
    return true;
  };
  return { child, stdin, stdout, stderr, record };
}

function sendInput(requestId: string, text: string) {
  const target: LinkTarget = { ...SCOPE, nativeId: "nat-1", title: "合成会话" };
  return { target, requestId, text, history: [], notes: [] };
}

async function expectShutdownAckOrExit(session: {
  call(method: string, params?: unknown, opts?: { timeoutMs?: number }): Promise<unknown>;
}): Promise<void> {
  const outcome = await session.call("__shutdown").then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  if ("error" in outcome) {
    expect(outcome.error).toBeInstanceOf(RemoteBridgeCallError);
    expect((outcome.error as RemoteBridgeCallError).code).toBe("BRIDGE_EXITED");
  } else {
    expect(outcome.value).toEqual({ shutdown: true });
  }
}

describe("桥写入回执与明确拒绝边界", () => {
  it("回调迟到、背压、异步写错与取消：已交给流一律 sent=true，返回 uncertain 且只写一次", async () => {
    for (const mode of ["delay", "backpressure"] as const) {
      const harness = createControlledWriteChild(mode);
      const session = createBridgeSessionForChild(harness.child as unknown as ChildProcess, {
        sessionToken: SESSION_TOKEN,
        callTimeoutMs: 60,
        shutdownTimeoutMs: 40,
        closeGraceMs: 30,
      });
      harness.stdout.write('{"type":"ready","protocol":1}\n');
      await session.ready;
      const driver = createRemoteSshLinkDriver({
        scope: SCOPE,
        capabilities: CAPS,
        session,
        bridgeKey: "synthetic-bridge-key",
      });
      const result = await driver.send(sendInput("req-slow-write", "原文  "));
      expect(result, mode).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
      expect(harness.record.writeCalls, mode).toBe(1);
      expect(harness.record.chunks, mode).toHaveLength(1);
      const line = JSON.parse(harness.record.chunks[0]!.trim()) as { method: string; params: { input: { requestId: string } } };
      expect(line.method).toBe("driver.send");
      expect(line.params.input.requestId).toBe("req-slow-write");
      for (const callback of harness.record.callbacks) callback(null);
      await delay(20);
      expect(harness.record.writeCalls, mode).toBe(1);
      harness.child.emit("exit", 0, null);
      await session.close();
      await session.close();
    }

    const asyncError = createControlledWriteChild("async-error");
    const asyncSession = createBridgeSessionForChild(asyncError.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 1000,
      shutdownTimeoutMs: 40,
      closeGraceMs: 30,
    });
    asyncError.stdout.write('{"type":"ready","protocol":1}\n');
    await asyncSession.ready;
    const asyncDriver = createRemoteSshLinkDriver({ scope: SCOPE, capabilities: CAPS, session: asyncSession, bridgeKey: "synthetic-bridge-key" });
    expect(await asyncDriver.send(sendInput("req-async-error", "原文"))).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    let asyncCaught: unknown;
    try {
      await asyncSession.call("driver.send", { text: "second" });
    } catch (error) {
      asyncCaught = error;
    }
    expect(asyncCaught).toBeInstanceOf(RemoteBridgeCallError);
    expect((asyncCaught as RemoteBridgeCallError).code).toBe("BRIDGE_WRITE_FAILED");
    expect((asyncCaught as RemoteBridgeCallError).sent).toBe(true);
    expect(asyncError.record.writeCalls).toBe(2);
    asyncError.child.emit("exit", 0, null);
    await asyncSession.close();

    const abortHarness = createControlledWriteChild("delay");
    const abortSession = createBridgeSessionForChild(abortHarness.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 5000,
      shutdownTimeoutMs: 40,
      closeGraceMs: 30,
    });
    abortHarness.stdout.write('{"type":"ready","protocol":1}\n');
    await abortSession.ready;
    const controller = new AbortController();
    const pending = abortSession.call("driver.send", { text: "abort" }, { signal: controller.signal, timeoutMs: 5000 });
    await delay(5);
    controller.abort();
    let abortCaught: unknown;
    try {
      await pending;
    } catch (error) {
      abortCaught = error;
    }
    expect(abortCaught).toBeInstanceOf(RemoteBridgeCallError);
    expect((abortCaught as RemoteBridgeCallError).code).toBe("BRIDGE_ABORTED");
    expect((abortCaught as RemoteBridgeCallError).sent).toBe(true);
    expect(abortHarness.record.writeCalls).toBe(1);
    for (const callback of abortHarness.record.callbacks) callback(null);
    await delay(10);
    expect(abortHarness.record.writeCalls).toBe(1);
    abortHarness.child.emit("exit", 0, null);
    await abortSession.close();
  });

  it("同步写抛错、未就绪或已关闭、已销毁流均明确拒绝且不重投", async () => {
    const sync = createControlledWriteChild("sync-error");
    const syncSession = createBridgeSessionForChild(sync.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 500,
      shutdownTimeoutMs: 40,
      closeGraceMs: 30,
    });
    sync.stdout.write('{"type":"ready","protocol":1}\n');
    await syncSession.ready;
    const syncDriver = createRemoteSshLinkDriver({ scope: SCOPE, capabilities: CAPS, session: syncSession, bridgeKey: "synthetic-bridge-key" });
    expect(await syncDriver.send(sendInput("req-sync-error", "原文"))).toEqual({ status: "rejected", reason: "REMOTE_BRIDGE_NOT_SENT" });
    expect(sync.record.writeCalls).toBe(1);
    sync.child.emit("exit", 0, null);
    await syncSession.close();

    const closed = createControlledWriteChild("delay");
    const closedSession = createBridgeSessionForChild(closed.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 500,
      shutdownTimeoutMs: 40,
      closeGraceMs: 30,
    });
    closed.stdout.write('{"type":"ready","protocol":1}\n');
    await closedSession.ready;
    closed.child.emit("exit", 0, null);
    const closedDriver = createRemoteSshLinkDriver({ scope: SCOPE, capabilities: CAPS, session: closedSession, bridgeKey: "synthetic-bridge-key" });
    expect(await closedDriver.send(sendInput("req-closed", "原文"))).toEqual({ status: "rejected", reason: "REMOTE_BRIDGE_NOT_SENT" });
    expect(closed.record.writeCalls).toBe(0);
    await closedSession.close();

    const destroyed = createControlledWriteChild("delay");
    const destroyedSession = createBridgeSessionForChild(destroyed.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 500,
      shutdownTimeoutMs: 40,
      closeGraceMs: 30,
    });
    destroyed.stdout.write('{"type":"ready","protocol":1}\n');
    await destroyedSession.ready;
    destroyed.stdin.destroy();
    const destroyedDriver = createRemoteSshLinkDriver({ scope: SCOPE, capabilities: CAPS, session: destroyedSession, bridgeKey: "synthetic-bridge-key" });
    expect(await destroyedDriver.send(sendInput("req-destroyed", "原文"))).toEqual({ status: "rejected", reason: "REMOTE_BRIDGE_NOT_SENT" });
    expect(destroyed.record.writeCalls).toBe(0);
    destroyed.child.emit("exit", 0, null);
    await destroyedSession.close();
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 3. Remote runner bounded cleanup (normal exit, stdin EOF, hung dispose)                    */
/* ----------------------------------------------------------------------------------------- */

function readDisposeCount(recordPath: string): number {
  if (!existsSync(recordPath)) return 0;
  return readFileSync(recordPath, "utf8").split(/\r?\n/).filter((line) => line.trim() === "dispose").length;
}

function spawnRunnerFixture(dispose: "ok" | "hang") {
  const dir = makeCaseDir();
  const recordPath = join(dir, "dispose.log");
  writeFileSync(recordPath, "", "utf8");
  const factoryPath = join(dir, "factory.mjs");
  const source = [
    'import { appendFileSync } from "node:fs";',
    "export function createDriverHandler(config) {",
    "  return {",
    "    handle: async function(method, params) {",
    '      if (method === "echo") return { value: params && params.value !== undefined ? params.value : null };',
    "      return { ok: true };",
    "    },",
    "    dispose: async function() {",
    `      appendFileSync(${JSON.stringify(recordPath)}, "dispose\\n", "utf8");`,
    dispose === "hang" ? "      await new Promise(function () {});" : "",
    "    }",
    "  };",
    "}",
  ].join("\n");
  writeFileSync(factoryPath, source, "utf8");
  const runnerPath = join(dir, "runner.mjs");
  writeFileSync(runnerPath, buildRemoteRunnerScript(), "utf8");
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ factoryModulePath: factoryPath, sessionToken: SESSION_TOKEN }), "utf8");
  const child = spawn(process.execPath, [runnerPath, configPath], {
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    env: sanitizedChildEnv(),
  });
  trackedChildren.add(child);
  return { child, recordPath };
}

describe("runner 有界释放且只一次", () => {
  it("正常 __shutdown、stdin EOF 与重复关闭都只调用一次 dispose 且及时退出", async () => {
    const normal = spawnRunnerFixture("ok");
    const normalSession = createBridgeSessionForChild(normal.child, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 3000,
      shutdownTimeoutMs: 2000,
    });
    await normalSession.ready;
    expect(await normalSession.call("echo", { value: "合成" })).toEqual({ value: "合成" });
    await expectShutdownAckOrExit(normalSession);
    await waitForChildExit(normal.child, 2500);
    expect(readDisposeCount(normal.recordPath)).toBe(1);
    await normalSession.close();
    await normalSession.close();
    expect(readDisposeCount(normal.recordPath)).toBe(1);

    const eof = spawnRunnerFixture("ok");
    const eofSession = createBridgeSessionForChild(eof.child, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 3000,
      shutdownTimeoutMs: 2000,
    });
    await eofSession.ready;
    eof.child.stdin?.end();
    await waitForChildExit(eof.child, 2500);
    expect(readDisposeCount(eof.recordPath)).toBe(1);
    await eofSession.close();
    expect(readDisposeCount(eof.recordPath)).toBe(1);

    const duplicated = spawnRunnerFixture("ok");
    const lines: string[] = [];
    duplicated.child.stdout?.setEncoding("utf8");
    duplicated.child.stdout?.on("data", (chunk: string) => lines.push(chunk));
    await waitForCondition(() => lines.join("").includes('"type":"ready"'), 3000, "runner ready line");
    duplicated.child.stdin?.write(
      `${JSON.stringify({ id: 1, method: "__shutdown" })}\n${JSON.stringify({ id: 2, method: "__shutdown" })}\n`,
    );
    await waitForChildExit(duplicated.child, 2500);
    expect(readDisposeCount(duplicated.recordPath)).toBe(1);
  });

  it("dispose 悬挂时 __shutdown 与 EOF 在超时内退出且只释放一次", async () => {
    const hungShutdown = spawnRunnerFixture("hang");
    const hungSession = createBridgeSessionForChild(hungShutdown.child, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 3000,
      shutdownTimeoutMs: 2500,
    });
    await hungSession.ready;
    const started = Date.now();
    await expectShutdownAckOrExit(hungSession);
    await waitForChildExit(hungShutdown.child, 2500);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(readDisposeCount(hungShutdown.recordPath)).toBe(1);
    await hungSession.close();
    expect(readDisposeCount(hungShutdown.recordPath)).toBe(1);

    const hungEof = spawnRunnerFixture("hang");
    const hungEofSession = createBridgeSessionForChild(hungEof.child, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 3000,
      shutdownTimeoutMs: 2500,
    });
    await hungEofSession.ready;
    const eofStarted = Date.now();
    hungEof.child.stdin?.end();
    await waitForChildExit(hungEof.child, 2500);
    expect(Date.now() - eofStarted).toBeLessThan(3500);
    expect(readDisposeCount(hungEof.recordPath)).toBe(1);
    await hungEofSession.close();
    expect(readDisposeCount(hungEof.recordPath)).toBe(1);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 4. Local ChildBridgeSession bounded cleanup and once semantics                            */
/* ----------------------------------------------------------------------------------------- */

function createFakeExitChild() {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let kills = 0;
  let exitEmitted = false;
  child.pid = 973001;
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = () => {
    kills += 1;
    if (!exitEmitted) {
      exitEmitted = true;
      setImmediate(() => {
        child.emit("exit", null, "SIGTERM");
        child.emit("close", null, "SIGTERM");
      });
    }
    return true;
  };
  return { child, stdin, stdout, stderr, killCount: () => kills };
}

function cleanupOptions(overrides: Record<string, unknown> = {}) {
  const state = { remote: 0, local: 0, warnings: [] as string[] };
  const options = {
    sessionToken: SESSION_TOKEN,
    remoteTempRoot: "D:\\fake-temp",
    remoteDir: "D:\\fake-temp\\SF_LINK_abcdefgh",
    localDir: "D:\\fake-temp\\sf-link-ssh-abc123",
    cleanupRemote: async () => {
      state.remote += 1;
    },
    cleanupLocal: () => {
      state.local += 1;
    },
    onWarning: (message: string) => {
      state.warnings.push(message);
    },
    cleanupTimeoutMs: 80,
    ...overrides,
  };
  return { state, options };
}

describe("ChildBridgeSession 自动释放与幂等清理", () => {
  it("子进程退出、输出关闭、输入错误与启动前退出均自动清理一次，显式关闭不重复", async () => {
    const exitChild = createFakeExitChild();
    const exitCleanup = cleanupOptions();
    const exitSession = createBridgeSessionForChild(exitChild.child as unknown as ChildProcess, exitCleanup.options);
    exitChild.stdout.write('{"type":"ready","protocol":1}\n');
    await exitSession.ready;
    exitChild.child.emit("exit", 0, null);
    exitChild.child.emit("close", 0, null);
    await waitForCondition(() => exitCleanup.state.remote === 1 && exitCleanup.state.local === 1, 1000, "exit cleanup");
    await delay(20);
    expect(exitCleanup.state.remote).toBe(1);
    expect(exitCleanup.state.local).toBe(1);
    await exitSession.close();
    await exitSession.close();
    expect(exitCleanup.state.remote).toBe(1);
    expect(exitCleanup.state.local).toBe(1);

    const stdoutChild = createFakeExitChild();
    const stdoutCleanup = cleanupOptions();
    const stdoutSession = createBridgeSessionForChild(stdoutChild.child as unknown as ChildProcess, stdoutCleanup.options);
    stdoutChild.stdout.write('{"type":"ready","protocol":1}\n');
    await stdoutSession.ready;
    stdoutChild.stdout.end();
    await waitForCondition(() => stdoutCleanup.state.remote === 1 && stdoutCleanup.state.local === 1, 1000, "stdout cleanup");
    await stdoutSession.close();
    expect(stdoutCleanup.state.remote).toBe(1);
    expect(stdoutCleanup.state.local).toBe(1);

    const stdinChild = createFakeExitChild();
    const stdinCleanup = cleanupOptions();
    const stdinSession = createBridgeSessionForChild(stdinChild.child as unknown as ChildProcess, stdinCleanup.options);
    stdinChild.stdout.write('{"type":"ready","protocol":1}\n');
    await stdinSession.ready;
    stdinChild.stdin.emit("error", new Error("synthetic-stdin-break"));
    await waitForCondition(() => stdinCleanup.state.remote === 1 && stdinCleanup.state.local === 1, 1000, "stdin cleanup");
    await stdinSession.close();
    expect(stdinCleanup.state.remote).toBe(1);
    expect(stdinCleanup.state.local).toBe(1);

    const earlyChild = createFakeExitChild();
    const earlyCleanup = cleanupOptions();
    const earlySession = createBridgeSessionForChild(earlyChild.child as unknown as ChildProcess, earlyCleanup.options);
    earlyChild.child.emit("exit", 1, null);
    await expect(earlySession.ready).rejects.toMatchObject({ code: "BRIDGE_EXITED", sent: false });
    await waitForCondition(() => earlyCleanup.state.remote === 1 && earlyCleanup.state.local === 1, 1000, "early cleanup");
    await earlySession.close();
    expect(earlyCleanup.state.remote).toBe(1);
    expect(earlyCleanup.state.local).toBe(1);
  });

  it("关闭握手超时仍有界返回，清理悬挂按超时告警且不二次调用", async () => {
    const timeoutChild = createFakeExitChild();
    const timeoutCleanup = cleanupOptions({ shutdownTimeoutMs: 50, closeGraceMs: 40, callTimeoutMs: 100 });
    const timeoutSession = createBridgeSessionForChild(timeoutChild.child as unknown as ChildProcess, timeoutCleanup.options);
    timeoutChild.stdout.write('{"type":"ready","protocol":1}\n');
    await timeoutSession.ready;
    const timeoutStarted = Date.now();
    await timeoutSession.close();
    expect(Date.now() - timeoutStarted).toBeLessThan(2500);
    expect(timeoutCleanup.state.remote).toBe(1);
    expect(timeoutCleanup.state.local).toBe(1);
    await timeoutSession.close();
    expect(timeoutCleanup.state.remote).toBe(1);
    expect(timeoutCleanup.state.local).toBe(1);

    const hungChild = createFakeExitChild();
    const hungState = { remote: 0, local: 0, warnings: [] as string[] };
    const hungSession = createBridgeSessionForChild(hungChild.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      remoteTempRoot: "D:\\fake-temp",
      remoteDir: "D:\\fake-temp\\SF_LINK_abcdefgh",
      localDir: "D:\\fake-temp\\sf-link-ssh-abc123",
      cleanupRemote: () => {
        hungState.remote += 1;
        return new Promise<void>(() => {});
      },
      cleanupLocal: () => {
        hungState.local += 1;
      },
      onWarning: (message: string) => {
        hungState.warnings.push(message);
      },
      cleanupTimeoutMs: 70,
    });
    hungChild.stdout.write('{"type":"ready","protocol":1}\n');
    await hungSession.ready;
    hungChild.child.emit("exit", 0, null);
    const hungStarted = Date.now();
    await hungSession.close();
    expect(Date.now() - hungStarted).toBeLessThan(2000);
    expect(hungState.remote).toBe(1);
    expect(hungState.local).toBe(1);
    expect(hungState.warnings.some((warning) => warning.includes("CLEANUP_TIMEOUT"))).toBe(true);
    await hungSession.close();
    expect(hungState.remote).toBe(1);
    expect(hungState.local).toBe(1);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 5. Proxy scope checks (inspect nativeId, wrong-scope send)                                */
/* ----------------------------------------------------------------------------------------- */

describe("轨一代理范围核对", () => {
  it("错域 send 直接拒绝且不触发会话调用，inspect 返回另一 nativeId 时判为 mismatch", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const session = {
      async call(method: string, params?: unknown): Promise<unknown> {
        calls.push({ method, params });
        if (method === "driver.inspect") {
          return {
            status: "ready",
            target: { ...SCOPE, deviceId: "remote-actual-device", nativeId: "other-native", title: "合成会话" },
          };
        }
        return {};
      },
    };
    const driver = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: CAPS,
      session,
      bridgeKey: "synthetic-bridge-key",
    });
    const wrongTarget: LinkTarget = { ...SCOPE, deviceId: "dev-other-device", nativeId: "nat-1", title: "合成会话" };
    const rejected = await driver.send({
      target: wrongTarget,
      requestId: "req-wrong-scope",
      text: "原文",
      history: [],
      notes: [],
    });
    expect(rejected).toEqual({ status: "rejected", reason: "TARGET_MISMATCH" });
    expect(calls).toHaveLength(0);
    const checked = await driver.inspect("nat-1");
    expect(checked).toEqual({ status: "mismatch" });
    expect(calls).toHaveLength(1);
    expect((calls[0]!.params as { nativeId: string }).nativeId).toBe("nat-1");
  });

  it("代理独立核对设备、会话、全空白与畸形项，绝不改写错误设备，空白输入不触达会话", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    let listResponse: unknown = { targets: [], complete: true };
    let inspectResponse: unknown = { status: "unknown" };
    let createResponse: unknown = null;
    let observeResponse: unknown = [];
    const session = {
      async call(method: string, params?: unknown): Promise<unknown> {
        calls.push({ method, params });
        if (method === "driver.list") return listResponse;
        if (method === "driver.inspect") return inspectResponse;
        if (method === "driver.create") return createResponse;
        if (method === "driver.observe") return observeResponse;
        return {};
      },
    };
    const driver = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: CAPS,
      session,
      bridgeKey: "synthetic-bridge-key",
    });
    const goodTarget: LinkTarget = { ...SCOPE, nativeId: "nat-ok", title: "合成会话" };

    listResponse = {
      targets: [
        goodTarget,
        { ...SCOPE, deviceId: "dev-other-device", nativeId: "nat-device", title: "错设备" },
        { ...SCOPE, profileId: "prof-other", nativeId: "nat-profile", title: "错账号" },
        { ...SCOPE, workspace: "D:/other", nativeId: "nat-workspace", title: "错工作区" },
        { ...SCOPE, app: "dsh", nativeId: "nat-app", title: "错应用" },
        { ...SCOPE, nativeId: "   ", title: "全空白" },
        { ...SCOPE, nativeId: "nat-title", title: 7 },
        null,
      ],
      complete: true,
    };
    expect(await driver.list("")).toEqual({ targets: [goodTarget], complete: false });
    listResponse = {
      targets: [{ ...SCOPE, deviceId: "dev-other-device", nativeId: "nat-device", title: "错设备" }],
      complete: true,
    };
    expect(await driver.list("")).toEqual({ targets: [], complete: false });
    listResponse = { targets: [], complete: "yes" };
    expect(await driver.list("")).toEqual({ targets: [], complete: false });
    listResponse = { targets: [goodTarget], complete: true };
    expect(await driver.list("")).toEqual({ targets: [goodTarget], complete: true });

    inspectResponse = { status: "ready", target: { ...SCOPE, deviceId: "dev-other-device", nativeId: "nat-ok", title: "错设备" } };
    expect(await driver.inspect("nat-ok")).toEqual({ status: "mismatch" });
    inspectResponse = { status: "ready", target: { ...SCOPE, profileId: "prof-other", nativeId: "nat-ok", title: "错账号" } };
    expect(await driver.inspect("nat-ok")).toEqual({ status: "mismatch" });
    inspectResponse = { status: "ready", target: { ...SCOPE, nativeId: "other-native", title: "错会话" } };
    expect(await driver.inspect("nat-ok")).toEqual({ status: "mismatch" });
    inspectResponse = { status: "ready", target: { ...SCOPE, nativeId: "   ", title: "全空白" } };
    expect(await driver.inspect("nat-ok")).toEqual({ status: "unknown" });
    inspectResponse = { status: "ready", target: null };
    expect(await driver.inspect("nat-ok")).toEqual({ status: "unknown" });
    const callsBeforeBlankInspect = calls.length;
    expect(await driver.inspect("   ")).toEqual({ status: "unknown" });
    expect(calls.length).toBe(callsBeforeBlankInspect);

    createResponse = { ...SCOPE, deviceId: "dev-other-device", nativeId: "nat-new", title: "错设备" };
    await expect(driver.create({ title: "新会话", requestId: "req-create-device" })).rejects.toMatchObject({
      code: "BRIDGE_SCOPE_MISMATCH",
      sent: true,
    });
    createResponse = { ...SCOPE, workspace: "D:/other", nativeId: "nat-new", title: "错工作区" };
    await expect(driver.create({ title: "新会话", requestId: "req-create-workspace" })).rejects.toMatchObject({
      code: "BRIDGE_SCOPE_MISMATCH",
      sent: true,
    });
    createResponse = { ...SCOPE, nativeId: "   ", title: "全空白" };
    await expect(driver.create({ title: "新会话", requestId: "req-create-blank" })).rejects.toMatchObject({
      code: "BRIDGE_INVALID_RESPONSE",
      sent: true,
    });
    createResponse = null;
    await expect(driver.create({ title: "新会话", requestId: "req-create-null" })).rejects.toMatchObject({
      code: "BRIDGE_INVALID_RESPONSE",
      sent: true,
    });

    calls.length = 0;
    const rejectedTargets: unknown[] = [
      { ...SCOPE, deviceId: "dev-other-device", nativeId: "nat-ok", title: "错设备" },
      { ...SCOPE, profileId: "prof-other", nativeId: "nat-ok", title: "错账号" },
      { ...SCOPE, workspace: "D:/other", nativeId: "nat-ok", title: "错工作区" },
      { ...SCOPE, app: "dsh", nativeId: "nat-ok", title: "错应用" },
      { ...SCOPE, nativeId: "   ", title: "全空白" },
      { ...SCOPE, nativeId: "nat-ok", title: 7 },
      null,
    ];
    for (const target of rejectedTargets) {
      const result = await driver.send({
        target: target as LinkTarget,
        requestId: "req-rejected-target",
        text: "原文",
        history: [],
        notes: [],
      });
      expect(result, JSON.stringify(target)).toEqual({ status: "rejected", reason: "TARGET_MISMATCH" });
    }
    expect(calls).toEqual([]);

    await expect(driver.observe!("   ")).rejects.toThrow(/目标标识/);
    expect(calls).toEqual([]);
    observeResponse = [{ role: "assistant", text: "坏了", eventId: "   " }];
    await expect(driver.observe!("nat-ok")).rejects.toMatchObject({ code: "BRIDGE_INVALID_RESPONSE", sent: true });
    expect(calls).toHaveLength(1);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 6. Generated factory: strict scope/bridgeKey/target matching and ACP prerequisites        */
/* ----------------------------------------------------------------------------------------- */

function writeSyntheticDriverTree(baseDir: string, logPath: string): string {
  const codexPath = join(baseDir, "src/host/adapters/agent-link-codex.ts");
  mkdirSync(dirname(codexPath), { recursive: true });
  const codexSource = [
    'import { appendFileSync } from "node:fs";',
    `const LOG_PATH = ${JSON.stringify(logPath)};`,
    "function record(entry) { appendFileSync(LOG_PATH, JSON.stringify(entry) + String.fromCharCode(10), 'utf8'); }",
    "export function createCodexLinkDriver(options) {",
    "  const scope = options.scope;",
    "  const caps = { tiers: { sidebar: 'available', background: 'available', task: 'unsupported', connector: 'unsupported' }, create: true, resume: true, context: true, observe: true };",
    "  record({ method: 'construct' });",
    "  function makeTarget(nativeId, title, override) {",
    "    return Object.assign({ app: scope.app, deviceId: scope.deviceId, profileId: scope.profileId, workspace: scope.workspace, nativeId: nativeId, title: title }, override || {});",
    "  }",
    "  return {",
    "    scope: scope,",
    "    capabilities: caps,",
    "    identity: { fingerprint: 'fp-synthetic-1' },",
    "    async ready() { return true; },",
    "    async list(query) {",
    "      record({ method: 'list', query: query });",
    "      if (query === 'bad-list') return { targets: [makeTarget('bad-1', '越域', { workspace: 'D:/other' })], complete: true };",
    "      if (query === 'bad-list-device') return { targets: [makeTarget('bad-2', '越域', { deviceId: 'dev-other' })], complete: true };",
    "      return { targets: [makeTarget('nat-1', '合成会话')], complete: true };",
    "    },",
    "    async inspect(nativeId) {",
    "      record({ method: 'inspect', nativeId: nativeId });",
    "      if (nativeId === 'wrong-native') return { status: 'ready', target: makeTarget('other-native', '合成会话') };",
    "      if (nativeId === 'wrong-scope') return { status: 'ready', target: makeTarget('wrong-scope', '合成会话', { profileId: 'prof-other' }) };",
    "      if (nativeId === 'wrong-device') return { status: 'ready', target: makeTarget('wrong-device', '合成会话', { deviceId: 'dev-other' }) };",
    "      return { status: 'ready', target: makeTarget(nativeId, '合成会话') };",
    "    },",
    "    async create(input) {",
    "      record({ method: 'create', title: input.title });",
    "      if (input.title === 'bad-target') return makeTarget('nat-bad', '坏目标', { deviceId: 'dev-other' });",
    "      return makeTarget('nat-new', input.title);",
    "    },",
    "    async send(input) {",
    "      record({ method: 'send', requestId: input.requestId });",
    "      if (input.text === 'bad-result') return { status: 'mystery' };",
    "      return { status: 'completed', reply: '已接收', eventId: 'evt-' + input.requestId };",
    "    },",
    "    async observe(nativeId) {",
    "      record({ method: 'observe', nativeId: nativeId });",
    "      return [{ role: 'assistant', text: '历史', eventId: 'evt-h1' }];",
    "    },",
    "    async close() { record({ method: 'close' }); },",
    "  };",
    "}",
  ].join("\n");
  writeFileSync(codexPath, codexSource, "utf8");
  const acpPath = join(baseDir, "src/host/adapters/agent-link-acp.ts");
  writeFileSync(acpPath, "export async function createAcpLinkDriver() { throw new Error('synthetic acp driver unused'); }\n", "utf8");
  const poolPath = join(baseDir, "src/host/acp-prototype/PersistentAcpClientPool.ts");
  mkdirSync(dirname(poolPath), { recursive: true });
  writeFileSync(
    poolPath,
    "export class PersistentAcpClientPool { constructor() {} async acquire() { throw new Error('synthetic pool unused'); } async shutdown() {} }\n",
    "utf8",
  );
  const factoryPath = join(baseDir, "factory.mjs");
  writeFileSync(factoryPath, buildRemoteDriverFactoryMjs(), "utf8");
  return factoryPath;
}

describe("远端工厂 bridgeKey 与实际 scope、目标强制匹配", () => {
  it("所有 driver.* 请求须同时匹配 bridgeKey、已核验范围与实际驱动范围；错配不触达驱动", async () => {
    const caseDir = makeCaseDir();
    const workspaceDir = join(caseDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const logPath = join(caseDir, "driver-calls.ndjson");
    const factoryPath = writeSyntheticDriverTree(caseDir, logPath);
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(factoryPath).href)) as {
      createDriverHandler: (config: Record<string, unknown>) => Promise<{
        handle: (method: string, params?: unknown) => Promise<unknown>;
        dispose: () => Promise<void>;
      }>;
    };
    const handler = await loaded.createDriverHandler({
      factoryModulePath: factoryPath,
      modulesDir: caseDir,
      codexHome: join(caseDir, "synthetic-codex-home"),
      sessionToken: SESSION_TOKEN,
    });
    const resetLog = (): void => {
      writeFileSync(logPath, "", "utf8");
    };
    const readCalls = (): Array<Record<string, any>> => readJsonLines(logPath);
    try {
      const deviceId = "dev-remote-synthetic";
      const bridgeKey = remoteBridgeKeyOf({ deviceId, app: "codex" });
      const verified = await handler.handle("verify", {
        app: "codex",
        bridgeKey,
        scope: { app: "codex", deviceId, profileId: "pending", workspace: workspaceDir },
        workspace: workspaceDir,
      });
      expect(verified).toMatchObject({ ok: true, fingerprint: "fp-synthetic-1", scope: { app: "codex", deviceId } });
      const scope = (verified as { scope: LinkScope }).scope;
      expect(scope.profileId).toMatch(/^rpf_[0-9a-f]{40}$/);
      expect(scope.workspace.length).toBeGreaterThan(0);
      const valid = (): Record<string, unknown> => ({ bridgeKey, scope });
      const target = { ...scope, nativeId: "nat-1", title: "合成会话" };
      const sendPayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
        target,
        requestId: "req-send-1",
        text: "原文",
        history: [],
        notes: [],
        ...overrides,
      });

      resetLog();
      expect(await handler.handle("driver.list", { ...valid(), query: "" })).toEqual({
        targets: [target],
        complete: true,
      });
      expect(await handler.handle("driver.inspect", { ...valid(), nativeId: "nat-1" })).toEqual({
        status: "ready",
        target,
      });
      expect(await handler.handle("driver.create", { ...valid(), input: { title: "新会话", requestId: "req-create-1" } })).toMatchObject({
        app: "codex",
        deviceId,
        profileId: scope.profileId,
        workspace: scope.workspace,
        nativeId: "nat-new",
        title: "新会话",
      });
      expect(await handler.handle("driver.send", { ...valid(), input: sendPayload() })).toEqual({
        status: "completed",
        reply: "已接收",
        eventId: "evt-req-send-1",
      });
      expect(await handler.handle("driver.observe", { ...valid(), nativeId: "nat-1" })).toEqual([
        { role: "assistant", text: "历史", eventId: "evt-h1" },
      ]);
      expect(await handler.handle("driver.fingerprint", valid())).toEqual({ fingerprint: "fp-synthetic-1" });
      expect(readCalls().map((call) => call.method)).toEqual(["list", "inspect", "create", "send", "observe"]);

      const mismatchedScopes: LinkScope[] = [
        { ...scope, deviceId: "dev-other" },
        { ...scope, profileId: "prof-other" },
        { ...scope, workspace: "D:/other" },
        { ...scope, app: "workbuddy" },
      ];
      for (const wrongScope of mismatchedScopes) {
        for (const method of ["driver.fingerprint", "driver.list", "driver.observe", "driver.close"]) {
          resetLog();
          await expect(
            handler.handle(method, { bridgeKey, scope: wrongScope, query: "", nativeId: "nat-1" }),
          ).rejects.toMatchObject({ code: "SCOPE_MISMATCH" });
          expect(readCalls(), `${method} ${JSON.stringify(wrongScope)}`).toEqual([]);
        }
      }

      resetLog();
      await expect(handler.handle("driver.fingerprint", { scope })).rejects.toMatchObject({ code: "SCOPE_MISMATCH" });
      await expect(handler.handle("driver.list", { scope, query: "" })).rejects.toMatchObject({ code: "SCOPE_MISMATCH" });
      await expect(
        handler.handle("driver.fingerprint", { bridgeKey: "wrong-derived-key", scope }),
      ).rejects.toMatchObject({ code: "DRIVER_NOT_READY" });
      await expect(
        handler.handle("driver.list", { scope: { deviceId, app: "codex" } }),
      ).rejects.toMatchObject({ code: "SCOPE_MISMATCH" });
      expect(readCalls()).toEqual([]);

      for (const scopeOverride of [
        { deviceId: "dev-other" },
        { profileId: "prof-other" },
        { workspace: "D:/other" },
        { app: "workbuddy" },
      ]) {
        resetLog();
        await expect(
          handler.handle("driver.send", {
            ...valid(),
            input: sendPayload({ target: { ...target, ...scopeOverride } }),
          }),
        ).rejects.toMatchObject({ code: "INVALID_INPUT" });
        expect(readCalls(), JSON.stringify(scopeOverride)).toEqual([]);
      }
      resetLog();
      await expect(
        handler.handle("driver.send", { ...valid(), input: sendPayload({ target: { ...target, nativeId: "" } }) }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(readCalls()).toEqual([]);

      resetLog();
      await expect(handler.handle("driver.send", { ...valid(), input: sendPayload({ text: "bad-result" }) })).rejects.toMatchObject({
        code: "INVALID_RESPONSE",
      });
      expect(readCalls().map((call) => call.method)).toEqual(["send"]);

      await expect(handler.handle("driver.list", { ...valid(), query: "bad-list" })).rejects.toMatchObject({ code: "SCOPE_MISMATCH" });
      await expect(handler.handle("driver.list", { ...valid(), query: "bad-list-device" })).rejects.toMatchObject({ code: "SCOPE_MISMATCH" });
      await expect(handler.handle("driver.inspect", { ...valid(), nativeId: "wrong-native" })).rejects.toMatchObject({ code: "SCOPE_MISMATCH" });
      await expect(handler.handle("driver.inspect", { ...valid(), nativeId: "wrong-scope" })).rejects.toMatchObject({ code: "SCOPE_MISMATCH" });
      await expect(handler.handle("driver.inspect", { ...valid(), nativeId: "wrong-device" })).rejects.toMatchObject({ code: "SCOPE_MISMATCH" });
      await expect(
        handler.handle("driver.create", { ...valid(), input: { title: "bad-target", requestId: "req-bad-target" } }),
      ).rejects.toMatchObject({ code: "SCOPE_MISMATCH" });

      const wrongVerify = await handler.handle("verify", {
        app: "codex",
        bridgeKey: remoteBridgeKeyOf({ deviceId, app: "workbuddy" }),
        scope: { app: "codex", deviceId, profileId: "pending", workspace: workspaceDir },
        workspace: workspaceDir,
      });
      expect(wrongVerify).toMatchObject({ ok: false });

      resetLog();
      expect(await handler.handle("driver.close", valid())).toEqual({ closed: true });
      expect(await handler.handle("driver.close", valid())).toEqual({ closed: false });
      expect(readCalls().map((call) => call.method)).toEqual(["close"]);
      await expect(handler.handle("driver.fingerprint", valid())).rejects.toMatchObject({ code: "DRIVER_NOT_READY" });
    } finally {
      await handler.dispose();
    }
  });

  it("远端缺少 ACP 依赖时明确报告安装前提，不用私有接口", async () => {
    const caseDir = makeCaseDir();
    const workspaceDir = join(caseDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const dummyExe = join(caseDir, "synthetic-acp.exe");
    writeFileSync(dummyExe, "synthetic-placeholder", "utf8");
    const factoryPath = join(caseDir, "factory.mjs");
    writeFileSync(factoryPath, buildRemoteDriverFactoryMjs(), "utf8");
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(factoryPath).href)) as {
      createDriverHandler: (config: Record<string, unknown>) => Promise<{
        handle: (method: string, params?: unknown) => Promise<unknown>;
        dispose: () => Promise<void>;
      }>;
    };
    const missingRuntime = join(caseDir, "runtime-without-dependencies");
    const previousSource = process.env.DSH_SOURCE;
    const handler = await loaded.createDriverHandler({
      factoryModulePath: factoryPath,
      modulesDir: repoRoot,
      dshSource: missingRuntime,
      accountDirs: { workbuddy: join(caseDir, "workbuddy-home") },
      sessionToken: SESSION_TOKEN,
    });
    try {
      const deviceId = "dev-remote-synthetic";
      const verified = await handler.handle("verify", {
        app: "workbuddy",
        bridgeKey: remoteBridgeKeyOf({ deviceId, app: "workbuddy" }),
        scope: { app: "workbuddy", deviceId, profileId: "pending", workspace: workspaceDir },
        workspace: workspaceDir,
        launch: { command: dummyExe, args: ["--acp"] },
      });
      expect(verified).toMatchObject({ ok: false });
      const reason = (verified as { reason?: string }).reason ?? "";
      expect(reason).toContain("缺少 ACP 运行依赖");
      expect(reason).toContain("安装");
      expect(reason).toContain("DSH_SOURCE");
      expect(reason).toContain("@agentclientprotocol/sdk");
      expect(reason).toContain("@deepseek-ai/cordis");
      expect(reason).toContain("@deepseek-ai/dsh-subprocess-local");
    } finally {
      await handler.dispose();
      if (previousSource === undefined) delete process.env.DSH_SOURCE;
      else process.env.DSH_SOURCE = previousSource;
    }
  });

  it("无效的 codexExecutable 配置明确拒绝，不冒充可执行路径选择能力", async () => {
    const caseDir = makeCaseDir();
    const workspaceDir = join(caseDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const logPath = join(caseDir, "driver-calls.ndjson");
    const factoryPath = writeSyntheticDriverTree(caseDir, logPath);
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(factoryPath).href)) as {
      createDriverHandler: (config: Record<string, unknown>) => Promise<{
        handle: (method: string, params?: unknown) => Promise<unknown>;
        dispose: () => Promise<void>;
      }>;
    };
    const handler = await loaded.createDriverHandler({
      factoryModulePath: factoryPath,
      modulesDir: caseDir,
      codexHome: join(caseDir, "synthetic-codex-home"),
      codexExecutable: "D:\\synthetic-tools\\codex.exe",
      sessionToken: SESSION_TOKEN,
    });
    try {
      const deviceId = "dev-remote-synthetic";
      const verified = await handler.handle("verify", {
        app: "codex",
        bridgeKey: remoteBridgeKeyOf({ deviceId, app: "codex" }),
        scope: { app: "codex", deviceId, profileId: "pending", workspace: workspaceDir },
        workspace: workspaceDir,
      });
      expect(verified).toMatchObject({ ok: false });
      const reason = (verified as { reason?: string }).reason ?? "";
      expect(reason).toContain("codexExecutable");
      expect(reason).toContain("移除");
      expect(readJsonLines(logPath).filter((call) => call.method === "construct")).toHaveLength(0);
    } finally {
      await handler.dispose();
    }
  });
});

function invalidRemoteTransportGuards(): Array<[string, unknown]> {
  return [
    ["false", () => false],
    ["throw", () => { throw new Error("synthetic-revoked"); }],
    ["truthy-number", () => 1],
    ["truthy-string", () => "true"],
    ["object", () => ({})],
    ["null-return", () => null],
    ["async-true", async () => true],
    ["async-reject", () => Promise.reject(new Error("synthetic-revoked-later"))],
    ["thenable-reject", () => ({
      then: (_resolve: unknown, reject: (error: Error) => void) => { reject(new Error("synthetic-thenable")); },
    })],
    ["null-guard", null],
    ["boolean-guard", false],
    ["object-guard", {}],
    ["string-guard", "yes"],
  ];
}

describe("跨设备 SSH 桥：本机提交与等待 ready 后的最后授权复核", () => {
  it("等待连接 ready 期间 true→false：写入前复核并明确拒发，零本机写入", async () => {
    const harness = createControlledWriteChild("delay");
    const session = createBridgeSessionForChild(harness.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 400,
      shutdownTimeoutMs: 40,
      closeGraceMs: 30,
    });
    const driver = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: CAPS,
      session,
      bridgeKey: "synthetic-bridge-key",
    });
    let allowed = true;
    const guardCalls: boolean[] = [];
    const guardedSend = driver.send.bind(driver) as unknown as (
      input: ReturnType<typeof sendInput>, guard?: () => boolean,
    ) => Promise<{ status: string; reason?: string }>;
    const pending = guardedSend(sendInput("req-ready-auth", "原文"), () => {
      guardCalls.push(allowed);
      return allowed;
    });
    await delay(10);
    expect(guardCalls).toEqual([true]);
    expect(harness.record.writeCalls).toBe(0);
    allowed = false;
    harness.stdout.write('{"type":"ready","protocol":1}\n');
    await session.ready;
    await expect(pending).resolves.toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
    expect(guardCalls).toEqual([true, false]);
    expect(harness.record.writeCalls).toBe(0);
    expect(harness.record.chunks).toEqual([]);
    harness.child.emit("exit", 0, null);
    await session.close();
  });

  it("已就绪时 true 放行仅写一次且报文无回调；拒绝类零写入；投递后失效不改写为拒绝或重发", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const harness = createControlledWriteChild("delay");
      const session = createBridgeSessionForChild(harness.child as unknown as ChildProcess, {
        sessionToken: SESSION_TOKEN,
        callTimeoutMs: 1500,
        shutdownTimeoutMs: 40,
        closeGraceMs: 30,
      });
      harness.stdout.write('{"type":"ready","protocol":1}\n');
      await session.ready;
      const driver = createRemoteSshLinkDriver({
        scope: SCOPE,
        capabilities: CAPS,
        session,
        bridgeKey: "synthetic-bridge-key",
      });
      const guardedSend = driver.send.bind(driver) as unknown as (
        input: ReturnType<typeof sendInput>, guard?: unknown,
      ) => Promise<{ status: string; reason?: string; reply?: string; eventId?: string }>;

      const guard = Object.assign(() => true, { marker: "LOCAL-GUARD-ONLY" });
      const okPromise = guardedSend(sendInput("req-auth-ok", " 原文 \n🙂 "), guard);
      await waitForCondition(() => harness.record.writeCalls === 1, 1500, "first authorized write");
      const rawLine = harness.record.chunks[0]!;
      const line = JSON.parse(rawLine.trim()) as {
        id: number; method: string; params: { input: Record<string, unknown> };
      };
      expect(Object.keys(line).sort()).toEqual(["id", "method", "params"]);
      expect(line.method).toBe("driver.send");
      expect(line.params.input.text).toBe(" 原文 \n🙂 ");
      expect(rawLine).not.toContain("authorizeDispatch");
      expect(rawLine).not.toContain("LOCAL-GUARD-ONLY");
      expect(rawLine).not.toContain("marker");
      harness.stdout.write(`${JSON.stringify({
        id: line.id,
        ok: true,
        result: { status: "completed", reply: "好", eventId: "evt-auth-1" },
      })}\n`);
      await expect(okPromise).resolves.toEqual({
        status: "completed", reply: "好", eventId: "evt-auth-1",
      });
      expect(harness.record.writeCalls).toBe(1);

      for (const [label, badGuard] of invalidRemoteTransportGuards()) {
        const result = await guardedSend(sendInput(`req-auth-bad-${label}`, "不应写入"), badGuard);
        expect(result, label).toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
      }
      expect(harness.record.writeCalls).toBe(1);
      await delay(30);
      expect(unhandled).toEqual([]);

      // Authorized on both synchronous checks, written once, then the guard turns false:
      // the already-delivered request stays uncertain and is never rejected or resent.
      let guardCount = 0;
      const flipsAfterWrite = () => {
        guardCount += 1;
        return guardCount <= 2;
      };
      const uncertainPromise = guardedSend(sendInput("req-auth-uncertain", "已写入"), flipsAfterWrite);
      await waitForCondition(() => harness.record.writeCalls === 2, 1500, "second authorized write");
      expect(guardCount).toBe(2);
      harness.child.emit("exit", 1, null);
      await expect(uncertainPromise).resolves.toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
      expect(guardCount).toBe(2);
      expect(harness.record.writeCalls).toBe(2);
      await session.close();
      await session.close();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 15000);

  it("自定义会话先验后调且回调只在本地选项；AUTHORIZATION_UNVERIFIED 在 sent=false 时拒绝、sent=true 时不降级", async () => {
    const calls: Array<{ method: string; params: unknown; opts: unknown }> = [];
    const goodSession = {
      async call(method: string, params?: unknown, opts?: unknown): Promise<unknown> {
        calls.push({ method, params, opts });
        return { status: "completed", reply: "好", eventId: "evt-opts" };
      },
    };
    const driver = createRemoteSshLinkDriver({
      scope: SCOPE, capabilities: CAPS, session: goodSession, bridgeKey: "synthetic-bridge-key",
    });
    const guardedSend = driver.send.bind(driver) as unknown as (
      input: Record<string, unknown>, guard?: unknown,
    ) => Promise<{ status: string; reason?: string }>;
    const guard = () => true;
    const inputWithFunction = { ...sendInput("req-auth-opts", "原文"), authorizeDispatch: guard };
    await expect(guardedSend(inputWithFunction, guard)).resolves.toMatchObject({ status: "completed" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("driver.send");
    expect(JSON.stringify(calls[0]!.params)).not.toContain("authorizeDispatch");
    expect((calls[0]!.opts as { authorizeDispatch?: unknown }).authorizeDispatch).toBe(guard);

    let deniedCalls = 0;
    const deniedDriver = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: CAPS,
      session: { async call() { deniedCalls += 1; return {}; } },
      bridgeKey: "synthetic-bridge-key",
    });
    const deniedSend = deniedDriver.send.bind(deniedDriver) as unknown as (
      input: ReturnType<typeof sendInput>, guard?: unknown,
    ) => Promise<{ status: string; reason?: string }>;
    for (const [label, badGuard] of invalidRemoteTransportGuards()) {
      const result = await deniedSend(sendInput(`req-denied-${label}`, "不应触达"), badGuard);
      expect(result, label).toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
    }
    expect(deniedCalls).toBe(0);

    const notSentDriver = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: CAPS,
      bridgeKey: "synthetic-bridge-key",
      session: {
        async call() {
          throw new RemoteBridgeCallError("AUTHORIZATION_UNVERIFIED", "已拒发", { sent: false });
        },
      },
    });
    const notSentSend = notSentDriver.send.bind(notSentDriver) as unknown as typeof deniedSend;
    await expect(notSentSend(sendInput("req-not-sent", "原文"), () => true))
      .resolves.toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
    const sentDriver = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: CAPS,
      bridgeKey: "synthetic-bridge-key",
      session: {
        async call() {
          throw new RemoteBridgeCallError("AUTHORIZATION_UNVERIFIED", "已投递", { sent: true });
        },
      },
    });
    const sentSend = sentDriver.send.bind(sentDriver) as unknown as typeof deniedSend;
    await expect(sentSend(sendInput("req-sent", "原文"), () => true))
      .resolves.toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
  });
});
