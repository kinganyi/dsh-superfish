/**
 * Wave B backend-kernel HTTP dispatcher (K1 orchestration, K3 backup/paths, K4 capabilities, K5 truth/vault).
 *
 * Mounted inside `handleSampleV3Request` before Sample 1's catch-all fallback. The host passes
 * `rctx.isOwner` computed from the verified owner WeakMap; request bodies never carry trust.
 */
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { SessionLedgerStore } from "../../storage/session-ledger-store.ts";
import { OrchestrationKernelStore } from "../../storage/orchestration-kernel-store.ts";
import { previewPlacement, applyPlacement } from "../../app/orchestration/placement-service.ts";
import { BackupRestoreService } from "../../storage/backup-restore-service.ts";
import { PathGovernanceService } from "../../storage/path-governance-service.ts";
import { CapabilityCatalogStore } from "../../storage/capability-catalog-store.ts";
import { TruthProvenanceStore } from "../../storage/truth-provenance-store.ts";
import { VaultStudyStore } from "../../storage/vault-study-store.ts";
import { createOrchestrationKernelRouter, ORCHESTRATION_PREFIX } from "./orchestration-kernel-routes.ts";
import { createBackupRestoreRouter, BACKUP_RESTORE_ROUTE_PREFIX } from "./backup-restore-routes.ts";
import { createCapabilityCatalogRouter, CAPABILITY_CATALOG_PREFIX } from "./capability-catalog-routes.ts";
import { createTruthProvenanceRouter, TRUTH_PROVENANCE_PREFIX } from "./truth-provenance-routes.ts";
import type { SampleV3Runtime } from "./sample-v3-dispatch.ts";
import type { RouteContext } from "../route-helpers.ts";
import type { ServerResponse } from "node:http";

interface KernelHandlerSet {
  orch: ReturnType<typeof createOrchestrationKernelRouter>;
  backup: ReturnType<typeof createBackupRestoreRouter>;
  cap: ReturnType<typeof createCapabilityCatalogRouter>;
  truth: ReturnType<typeof createTruthProvenanceRouter>;
}

const handlersByDb = new WeakMap<SqlDatabase, KernelHandlerSet>();

function getHandlers(db: SqlDatabase): KernelHandlerSet {
  const cached = handlersByDb.get(db);
  if (cached) return cached;
  const handlers: KernelHandlerSet = {
    orch: createOrchestrationKernelRouter({
      ledger: new SessionLedgerStore(db),
      kernel: new OrchestrationKernelStore(db),
      placement: { previewPlacement, applyPlacement },
    }),
    backup: createBackupRestoreRouter({
      backups: new BackupRestoreService({ db }),
      paths: new PathGovernanceService(db),
    }),
    cap: createCapabilityCatalogRouter({ store: new CapabilityCatalogStore(db) }),
    truth: createTruthProvenanceRouter({
      truth: new TruthProvenanceStore(db),
      vault: new VaultStudyStore(db),
    }),
  };
  handlersByDb.set(db, handlers);
  return handlers;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export async function handleWaveBKernelsRequest(runtime: SampleV3Runtime, rctx: RouteContext): Promise<boolean> {
  const rawUrl = rctx.req.url || "/";
  const q = rawUrl.indexOf("?");
  const pathname = q < 0 ? rawUrl : rawUrl.slice(0, q);
  // Also accept the stripped `/v3/...` form used by createPanelRequestHandler's subpath view.
  const pathForKernel = pathname.startsWith("/superfish/api/v3")
    ? rawUrl
    : pathname.startsWith("/v3")
      ? `/superfish/api${rawUrl}`
      : rawUrl;
  const normPath = pathForKernel.split("?")[0] ?? pathForKernel;

  const isOrch = matchesPrefix(normPath, ORCHESTRATION_PREFIX);
  const isBackup = matchesPrefix(normPath, BACKUP_RESTORE_ROUTE_PREFIX);
  const isCap = matchesPrefix(normPath, CAPABILITY_CATALOG_PREFIX);
  const isTruth = matchesPrefix(normPath, TRUTH_PROVENANCE_PREFIX);
  if (!isOrch && !isBackup && !isCap && !isTruth) return false;

  const h = getHandlers(runtime.db);
  const method = (rctx.method || rctx.req.method || "GET").toUpperCase();
  let body: Record<string, unknown> | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) {
      if (!rctx.res.writableEnded) writeJson(rctx.res, 400, { ok: false, data: null, error: { code: "INVALID_JSON", message: "请求内容格式不正确" } });
      return true;
    }
    body = parsed.body;
  }
  const reqPayload = { method, path: pathForKernel, isOwner: rctx.isOwner === true, ...(body !== undefined ? { body } : {}) };
  try {
    if (isOrch) {
      const res = h.orch(reqPayload);
      writeJson(rctx.res, res.status, res.body);
    } else if (isBackup) {
      const res = await h.backup(reqPayload);
      writeJson(rctx.res, res.status, res.body);
    } else if (isCap) {
      const res = h.cap(reqPayload);
      writeJson(rctx.res, res.status, res.body);
    } else {
      const res = h.truth(reqPayload);
      writeJson(rctx.res, res.status, res.body);
    }
  } catch {
    writeJson(rctx.res, 500, { ok: false, data: null, error: { code: "INTERNAL_ERROR", message: "暂时无法处理，请稍后重试" } });
  }
  return true;
}
