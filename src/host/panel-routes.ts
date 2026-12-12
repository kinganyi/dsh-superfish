/**
 * Host HTTP API router for `/superfish/api/*` on DSH `ctx.webServer`.
 *
 * Security & contract invariants:
 *  - Strictly rejects `.` / `..` / `%2e` / `%2f` / `%5c` / `\` / null bytes BEFORE route dispatch.
 *  - Strict 1 MiB body size cap on JSON write endpoints.
 *  - Unified JSON envelope: `{ ok, data, error, meta: { ts, durationMs } }`.
 *  - Always sends `cache-control: no-store`.
 *  - Accepts ONLY `EngineForPanel` (compile-time narrowed port).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { EngineForPanel } from "../domain/engine.ts";
import { nowIso } from "../domain/ids.ts";
import type { DomainResult } from "../domain/types.ts";
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import { safeService, serviceSnapshot, type HostContextLike } from "./host-ctx.ts";
import { listToolsSafe, type DshToolsServiceLike } from "./tool-presence.ts";

export const DEFAULT_PANEL_API_PREFIX = "/superfish/api";
const MAX_JSON_BODY_BYTES = 1024 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export interface WebServerLike {
  register(route: {
    kind: "exact" | "prefix";
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
    auth?: "anonymous" | "required" | "deny";
  }): () => void;
}

export interface ApiEnvelope<T = unknown> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly meta: { readonly ts: string; readonly durationMs: number };
}

export function parseSafeSubpath(rawUrl: string, prefix: string): {
  readonly ok: true;
  readonly subpath: string;
  readonly segments: readonly string[];
  readonly searchParams: URLSearchParams;
} | {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
} {
  if (!rawUrl || rawUrl.includes("\0")) {
    return { ok: false, code: "INVALID_PATH", message: "Empty or null-byte URL rejected" };
  }
  const qIdx = rawUrl.indexOf("?");
  const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const rawQuery = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : "";

  if (/(%2e|%2f|%5c|\\)/i.test(rawPathname)) {
    return { ok: false, code: "PATH_TRAVERSAL_REJECTED", message: "Encoded dot/slash or backslash rejected" };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return { ok: false, code: "INVALID_URL_ENCODING", message: "Malformed percent encoding" };
  }

  const normalizedPrefix = prefix.replace(/\/+$/, "");
  if (decoded !== normalizedPrefix && !decoded.startsWith(`${normalizedPrefix}/`)) {
    return { ok: false, code: "PREFIX_MISMATCH", message: `Path does not match prefix ${normalizedPrefix}` };
  }

  const tail = decoded.slice(normalizedPrefix.length) || "/";
  const segments = tail.split("/").filter((s) => s.length > 0);
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.includes("\\") || seg.includes("\0")) {
      return { ok: false, code: "PATH_TRAVERSAL_REJECTED", message: `Illegal path segment: ${seg}` };
    }
  }

  return {
    ok: true,
    subpath: segments.length === 0 ? "/" : `/${segments.join("/")}`,
    segments,
    searchParams: new URLSearchParams(rawQuery),
  };
}

async function readJsonBody(req: IncomingMessage): Promise<
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string }
> {
  // Support mock test requests passing pre-parsed body directly
  const pre = (req as unknown as { body?: unknown }).body;
  if (pre !== undefined) {
    if (typeof pre === "object" && pre !== null && !Array.isArray(pre)) {
      return { ok: true, body: pre as Record<string, unknown> };
    }
    return { ok: false, status: 400, code: "INVALID_JSON", message: "Request body must be a JSON object" };
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (
      val:
        | { readonly ok: true; readonly body: Record<string, unknown> }
        | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string },
    ): void => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    if (typeof req.on !== "function") {
      finish({ ok: true, body: {} });
      return;
    }

    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > MAX_JSON_BODY_BYTES) {
        finish({ ok: false, status: 413, code: "BODY_TOO_LARGE", message: "JSON body exceeds 1 MiB limit" });
        return;
      }
      chunks.push(buf);
    });
    req.on("error", (err: Error) => {
      finish({ ok: false, status: 400, code: "BODY_READ_ERROR", message: err.message });
    });
    req.on("end", () => {
      if (total === 0) {
        finish({ ok: true, body: {} });
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish({ ok: false, status: 400, code: "INVALID_JSON", message: "JSON body must be an object" });
          return;
        }
        finish({ ok: true, body: parsed as Record<string, unknown> });
      } catch {
        finish({ ok: false, status: 400, code: "INVALID_JSON", message: "Malformed JSON payload" });
      }
    });
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: ApiEnvelope): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

function actorFromBody(body: Record<string, unknown>): string {
  const raw = typeof body.actor === "string" && body.actor.trim().length > 0 ? body.actor.trim() : "owner";
  return raw.slice(0, 64);
}

export function createPanelRequestHandler(deps: {
  readonly prefix: string;
  readonly engine: EngineForPanel;
  readonly ctx: HostContextLike;
  readonly outbox: EffectsOutbox;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const started = Date.now();
    const method = (req.method ?? "GET").toUpperCase();
    const parsed = parseSafeSubpath(req.url ?? "", deps.prefix);

    const envelope = <T>(
      ok: boolean,
      data: T | null,
      error: { readonly code: string; readonly message: string } | null,
    ): ApiEnvelope<T> => ({
      ok,
      data,
      error,
      meta: { ts: nowIso(), durationMs: Math.max(0, Date.now() - started) },
    });

    const respondDomain = async <T>(result: DomainResult<T>, okStatus = 200): Promise<void> => {
      if (!result.ok) {
        const codeStatus = result.code.endsWith("NOT_FOUND") ? 404 : 400;
        sendJson(res, codeStatus, envelope(false, null, { code: result.code, message: result.message }));
        return;
      }
      if (result.effects.length > 0) {
        await deps.outbox.flush(result.effects);
      }
      sendJson(res, okStatus, envelope(true, result.data, null));
    };

    if (!parsed.ok) {
      sendJson(res, 400, envelope(false, null, { code: parsed.code, message: parsed.message }));
      return;
    }

    const seg = parsed.segments;
    const sp = parsed.searchParams;

    try {
      // ── M0 Core Diagnostics ───────────────────────────────────────────────
      if (method === "GET" && parsed.subpath === "/health") {
        const result = deps.engine.getHealth();
        if (!result.ok) {
          sendJson(res, 500, envelope(false, null, { code: result.code, message: result.message }));
          return;
        }
        const toolsSvc = safeService<DshToolsServiceLike>(deps.ctx, "tools");
        const toolsProbe = listToolsSafe(toolsSvc);
        sendJson(
          res,
          200,
          envelope(
            true,
            {
              ...result.data,
              hostServices: serviceSnapshot(deps.ctx),
              toolsProbe: {
                state: toolsProbe.state,
                count: toolsProbe.tools.length,
                reason: toolsProbe.reason ?? null,
              },
            },
            null,
          ),
        );
        return;
      }

      if (method === "GET" && parsed.subpath === "/overview") {
        await respondDomain(deps.engine.getOverview());
        return;
      }

      if (method === "GET" && parsed.subpath === "/doctor") {
        const verifyChain = sp.get("verifyChain") === "1";
        await respondDomain(deps.engine.runDoctor({ verifyEventChain: verifyChain }));
        return;
      }

      if (method === "GET" && parsed.subpath === "/bots/brief") {
        await respondDomain(deps.engine.listBotsBrief());
        return;
      }

      // ── M1 Projects & Goals & Streams ─────────────────────────────────────
      if (method === "GET" && parsed.subpath === "/projects") {
        await respondDomain(deps.engine.listProjects());
        return;
      }

      if (method === "POST" && parsed.subpath === "/projects") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const typeVal = String(b.type ?? "mixed");
        if (!["code", "content", "ops", "mixed"].includes(typeVal)) {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_TYPE", message: "Invalid project type" }));
          return;
        }
        await respondDomain(
          deps.engine.createProject(
            {
              key: String(b.key ?? ""),
              name: String(b.name ?? ""),
              type: typeVal as "code" | "content" | "ops" | "mixed",
              contentKind: b.contentKind === "video" || b.contentKind === "article" ? b.contentKind : null,
              rootPath: typeof b.rootPath === "string" ? b.rootPath : null,
            },
            actorFromBody(b),
          ),
          201,
        );
        return;
      }

      if (method === "GET" && seg.length === 2 && seg[0] === "projects" && SAFE_ID_RE.test(seg[1]!)) {
        await respondDomain(deps.engine.getProjectDetail(seg[1]!));
        return;
      }

      if (method === "PATCH" && seg.length === 3 && seg[0] === "projects" && seg[2] === "root" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const rootPath = bodyRes.body.rootPath === null ? null : String(bodyRes.body.rootPath ?? "");
        await respondDomain(deps.engine.bindProjectRoot(seg[1]!, rootPath, actorFromBody(bodyRes.body)));
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "goal" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        await respondDomain(
          deps.engine.saveProjectGoal(seg[1]!, String(b.title ?? ""), String(b.content ?? ""), actorFromBody(b)),
          201,
        );
        return;
      }

      if (
        method === "PATCH"
        && seg.length === 5
        && seg[0] === "projects"
        && seg[2] === "streams"
        && seg[4] === "weight"
        && SAFE_ID_RE.test(seg[1]!)
        && SAFE_ID_RE.test(seg[3]!)
      ) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const weight = Number(bodyRes.body.weight);
        await respondDomain(
          deps.engine.updateStreamWeight(seg[1]!, seg[3]!, weight, actorFromBody(bodyRes.body)),
        );
        return;
      }

      if (method === "GET" && seg.length === 3 && seg[0] === "docs" && seg[2] === "content" && SAFE_ID_RE.test(seg[1]!)) {
        const compareTo = sp.get("compareTo");
        await respondDomain(deps.engine.readDocContent(seg[1]!, compareTo));
        return;
      }

      // ── M1 Sessions & Presence ────────────────────────────────────────────
      if (method === "GET" && parsed.subpath === "/sessions") {
        const unassignedOnly = sp.get("unassigned") === "1";
        const projectId = sp.get("projectId");
        await respondDomain(deps.engine.listSessions({ projectId, unassignedOnly }));
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "sessions" && seg[2] === "claim" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        await respondDomain(
          deps.engine.claimSessionToProject(
            seg[1]!,
            String(b.projectId ?? ""),
            typeof b.streamId === "string" ? b.streamId : null,
            actorFromBody(b),
          ),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "sessions" && seg[2] === "bot" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        await respondDomain(deps.engine.switchSessionBot(seg[1]!, String(b.botId ?? ""), actorFromBody(b)));
        return;
      }

      if (method === "GET" && parsed.subpath === "/presence") {
        await respondDomain(deps.engine.listPresence(sp.get("projectId")));
        return;
      }

      // ── M1 Persistent Broadcast Rooms ─────────────────────────────────────
      if (method === "GET" && parsed.subpath === "/rooms") {
        await respondDomain(deps.engine.listRooms(sp.get("projectId")));
        return;
      }

      if (method === "POST" && parsed.subpath === "/rooms") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        await respondDomain(
          deps.engine.createRoom(
            typeof b.projectId === "string" && b.projectId.length > 0 ? b.projectId : null,
            String(b.name ?? ""),
            String(b.topic ?? ""),
            actorFromBody(b),
          ),
          201,
        );
        return;
      }

      if (method === "GET" && seg.length === 3 && seg[0] === "rooms" && seg[2] === "messages" && SAFE_ID_RE.test(seg[1]!)) {
        const limit = Number(sp.get("limit") ?? 60);
        await respondDomain(deps.engine.listRoomMessages(seg[1]!, Number.isFinite(limit) ? limit : 60));
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "rooms" && seg[2] === "messages" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const kindVal = String(b.kind ?? "broadcast");
        const validKind = (["broadcast", "handoff", "status", "decision"].includes(kindVal)
          ? kindVal
          : "broadcast") as "broadcast" | "handoff" | "status" | "decision";
        await respondDomain(
          deps.engine.postRoomMessage({
            roomId: seg[1]!,
            sessionUid: typeof b.sessionUid === "string" ? b.sessionUid : null,
            botId: typeof b.botId === "string" ? b.botId : null,
            actor: actorFromBody(b),
            kind: validKind,
            body: String(b.body ?? ""),
            refs: Array.isArray(b.refs) ? b.refs.map(String) : [],
          }),
          201,
        );
        return;
      }

      sendJson(
        res,
        404,
        envelope(false, null, {
          code: "NOT_FOUND",
          message: `Unknown SuperFish route: ${method} ${parsed.subpath}`,
        }),
      );
    } catch (err) {
      sendJson(
        res,
        500,
        envelope(false, null, {
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  };
}

export function installPanelRoutes(deps: {
  readonly prefix: string;
  readonly engine: EngineForPanel;
  readonly ctx: HostContextLike;
  readonly outbox: EffectsOutbox;
}): () => void {
  const webServer = safeService<WebServerLike>(deps.ctx, "webServer");
  if (!webServer || typeof webServer.register !== "function") {
    return () => {};
  }
  const handler = createPanelRequestHandler(deps);
  return webServer.register({
    kind: "prefix",
    path: deps.prefix.replace(/\/+$/, ""),
    handler,
  });
}
