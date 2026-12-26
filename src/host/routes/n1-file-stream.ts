import type { IncomingMessage, ServerResponse } from "node:http";
import type { FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { extname, relative } from "node:path";
import type { RouteContext } from "../route-helpers.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { ArtifactLedgerService } from "../../app/artifacts/artifact-ledger-service.ts";
import { checkedPath, openChecked, safeAbsolute, within } from "../../app/artifacts/blob-files.ts";

const ALLOWED_EXT = new Map<string, string>([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"],
  [".gif", "image/gif"], [".bmp", "image/bmp"], [".mp4", "video/mp4"], [".webm", "video/webm"],
  [".mov", "video/quicktime"], [".mp3", "audio/mpeg"], [".wav", "audio/wav"], [".ogg", "audio/ogg"],
  [".m4a", "audio/mp4"], [".pdf", "application/pdf"],
]);

/** One byte range only. Reject malformed or ambiguous requests, including an empty pair. */
export function parseRangeHeader(value: string | undefined, size: number) {
  if (value === undefined) return null;
  const m = typeof value === "string" && /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!m || (!m[1] && !m[2]) || !size) return "invalid" as const;
  const first = Number(m[1]), last = m[2] ? Number(m[2]) : size - 1;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return "invalid" as const;
  const start = m[1] ? first : Math.max(0, size - last);
  const end = m[1] ? Math.min(last, size - 1) : size - 1;
  if (start >= size || end < start) return "invalid" as const;
  return { start, end };
}

function fail(res: ServerResponse, status: number) {
  if (!res.headersSent && !res.destroyed) {
    res.writeHead(status, { "Cache-Control": "private, no-store" });
    res.end();
  }
}

async function stream(req: IncomingMessage, res: ServerResponse, handle: FileHandle, total: number, ext: string) {
  try {
    const range = parseRangeHeader(req.headers?.range, total);
    const mime = ALLOWED_EXT.get(ext);
    const common = { "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
    if (range === "invalid") {
      res.writeHead(416, { ...common, "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    const start = range?.start ?? 0, end = range?.end ?? total - 1;
    res.writeHead(range ? 206 : 200, {
      ...common,
      "Content-Type": mime ?? "application/octet-stream",
      ...(!mime ? { "Content-Disposition": "attachment" } : {}),
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${total}` } : {}),
      "Content-Length": String(end - start + 1),
    });
    if (!total) res.end();
    else await pipeline(handle.createReadStream({ start, end }), res);
  } finally { await handle.close(); }
}

/** Shared by the two owner-gated transports. A digest alone must also exist in the ledger. */
export async function streamArtifactSnapshot(req: IncomingMessage, res: ServerResponse, sp: URLSearchParams,
  db: SqlDatabase | undefined, dataRoot: string | undefined) {
  const deliveryId = sp.get("deliveryId") ?? undefined, sha256 = sp.get("blob") ?? undefined;
  if (sp.has("path") || sp.getAll("deliveryId").length > 1 || sp.getAll("blob").length > 1
    || (!deliveryId && !sha256) || (deliveryId !== undefined && (!deliveryId.trim() || deliveryId.length > 256))
    || (sha256 !== undefined && !/^[a-f0-9]{64}$/.test(sha256))) return fail(res, 400);
  if (!db || !dataRoot) return fail(res, 503);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sf_artifact_snapshots'").get()) {
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" });
      res.end(JSON.stringify({ ok: false, error: { code: "ARTIFACT_LEDGER_NOT_READY", message: "快照账本尚未初始化" } }));
      return;
    }
    const ledger = new ArtifactLedgerService({ controlDb: db, dataRoot });
    const file = await ledger.openBlob({ deliveryId, sha256 });
    await stream(req, res, file.handle, file.size, file.ext);
  } catch { fail(res, 404); }
}

/** Only registered delivery paths or files under registered project roots may stream. */
export function isN1PathAllowed(db: { prepare(sql: string): { all(...args: unknown[]): unknown[] } }, real: string): boolean {
  try {
    const rows = db.prepare("SELECT uri FROM sf_outcome_deliveries WHERE uri IS NOT NULL").all() as { uri?: unknown }[];
    for (const row of rows) {
      if (typeof row.uri !== "string" || !safeAbsolute(row.uri) || relative(row.uri, real) !== "") continue;
      try { if (checkedPath(row.uri) === real) return true; } catch { /* missing or unsafe legacy path */ }
    }
    const roots = db.prepare("SELECT path FROM sf_project_roots WHERE path IS NOT NULL").all() as { path?: unknown }[];
    for (const row of roots) {
      if (typeof row.path !== "string") continue;
      try { if (within(checkedPath(row.path), real)) return true; } catch { /* unreadable root */ }
    }
  } catch { return false; }
  return false;
}

export async function handleN1FileStream(rctx: RouteContext): Promise<boolean> {
  if (rctx.method !== "GET" || rctx.subpath !== "/n1/file") return false;
  if (!rctx.requireOwner()) return true;
  const { sp, deps, req, res } = rctx;
  if (sp.has("deliveryId") || sp.has("blob")) {
    await streamArtifactSnapshot(req, res, sp, deps.controlDb, deps.dataDir);
    return true;
  }
  const raw = (sp.get("path") ?? "").trim();
  const ext = extname(raw).toLowerCase();
  if (!raw || raw.length > 1024 || sp.getAll("path").length !== 1) fail(res, 400);
  else if (!safeAbsolute(raw)) fail(res, 403);
  else if (!ALLOWED_EXT.has(ext)) fail(res, 404);
  else {
    try {
      const real = checkedPath(raw);
      if (!deps.controlDb || !isN1PathAllowed(deps.controlDb, real)) fail(res, 403);
      else {
        const { handle, stat } = await openChecked(real);
        await stream(req, res, handle, stat.size, ext);
      }
    } catch (error) { fail(res, (error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 403); }
  }
  return true;
}
