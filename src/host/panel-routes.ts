/**
 * Host HTTP API router for `/superfish/api/*` on DSH `ctx.webServer`.
 *
 * Security & contract invariants:
 *  - Strictly rejects `.` / `..` / `%2e` / `%2f` / `%5c` / `\` / null bytes BEFORE route dispatch.
 *  - Unified JSON envelope: `{ ok, data, error, meta: { ts, durationMs } }`.
 *  - Always sends `cache-control: no-store` (never returns stale cached readings).
 *  - Accepts ONLY `EngineForPanel` (compile-time narrowed port).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { EngineForPanel } from "../domain/engine.ts";
import { nowIso } from "../domain/ids.ts";
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import { safeService, serviceSnapshot, type HostContextLike } from "./host-ctx.ts";
import { listToolsSafe, type DshToolsServiceLike } from "./tool-presence.ts";

export const DEFAULT_PANEL_API_PREFIX = "/superfish/api";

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

/**
 * Validates raw request pathname against path traversal, dot segments, and encoded escape attempts.
 * Returns normalized subpath after `prefix` (e.g. `"/health"`), or `null` if invalid.
 */
export function parseSafeSubpath(rawUrl: string, prefix: string): {
  readonly ok: true;
  readonly subpath: string;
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

  // Reject encoded dots, slashes, backslashes, or literal backslashes BEFORE decoding.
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
    searchParams: new URLSearchParams(rawQuery),
  };
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: ApiEnvelope,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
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

    if (!parsed.ok) {
      sendJson(res, 400, envelope(false, null, { code: parsed.code, message: parsed.message }));
      return;
    }

    try {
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
        const result = deps.engine.getOverview();
        if (!result.ok) {
          sendJson(res, 500, envelope(false, null, { code: result.code, message: result.message }));
          return;
        }
        sendJson(res, 200, envelope(true, result.data, null));
        return;
      }

      if (method === "GET" && parsed.subpath === "/doctor") {
        const verifyChain = parsed.searchParams.get("verifyChain") === "1";
        const result = deps.engine.runDoctor({ verifyEventChain: verifyChain });
        if (!result.ok) {
          sendJson(res, 500, envelope(false, null, { code: result.code, message: result.message }));
          return;
        }
        sendJson(res, 200, envelope(true, result.data, null));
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
