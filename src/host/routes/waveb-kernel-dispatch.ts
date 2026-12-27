/**
 * Wave B backend-kernel HTTP dispatcher (K1, K3, K4, K5, K6, K7, K8, K9, K10).
 * Mounted inside `handleSampleV3Request` before Sample 1's catch-all fallback.
 * `rctx.isOwner` is computed by the host verified-owner boundary, never read from JSON.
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
import {
  PartnerOnboardingSaga,
  type BotProfilePort,
  type MembershipPort,
  type SessionProvisionPort,
} from "../../app/provisioning/partner-onboarding-saga.ts";
import { RuntimePlacementPreview } from "../../app/provisioning/runtime-placement-preview.ts";
import { HandoffReceiptStore } from "../../storage/handoff-receipt-store.ts";
import { SteeringLoopGuard } from "../../app/steering-handoff/loop-guard-service.ts";
import { IngestBatchLedger } from "../../storage/ingest-batch-ledger.ts";
import { IngestBatchService } from "../../app/ingest-batch/ingest-batch-service.ts";
import { createOrchestrationKernelRouter, ORCHESTRATION_PREFIX } from "./orchestration-kernel-routes.ts";
import { createBackupRestoreRouter, BACKUP_RESTORE_ROUTE_PREFIX } from "./backup-restore-routes.ts";
import { createCapabilityCatalogRouter, CAPABILITY_CATALOG_PREFIX } from "./capability-catalog-routes.ts";
import { createTruthProvenanceRouter, TRUTH_PROVENANCE_PREFIX } from "./truth-provenance-routes.ts";
import { createPartnerProvisioningRouter } from "./partner-provisioning-routes.ts";
import { createHandoffReceiptRouter, HANDOFF_RECEIPT_ROUTE_PREFIX } from "./handoff-receipt-routes.ts";
import { createIngestBatchRouter } from "./ingest-batch-routes.ts";
import { RuntimeCatalogService } from "../../app/runtime-detect/runtime-catalog-service.ts";
import { PartnerAssistService } from "../../app/runtime-detect/partner-assist-service.ts";
import { createRuntimeDetectRouter, RUNTIME_DETECT_PREFIX } from "./runtime-detect-routes.ts";
import { SelfContinuityStore } from "../../storage/self-continuity-store.ts";
import { createSelfContinuityRouter, SELF_CONTINUITY_PREFIX } from "./self-continuity-routes.ts";
import type { SampleV3Runtime } from "./sample-v3-dispatch.ts";
import type { RouteContext } from "../route-helpers.ts";
import type { ServerResponse } from "node:http";

const PROVISIONING_PREFIX = "/superfish/api/v3/provisioning";
const INGEST_BATCHES_PREFIX = "/superfish/api/v3/ingest-batches";

interface KernelHandlers {
  orch: ReturnType<typeof createOrchestrationKernelRouter>;
  backup: ReturnType<typeof createBackupRestoreRouter>;
  cap: ReturnType<typeof createCapabilityCatalogRouter>;
  truth: ReturnType<typeof createTruthProvenanceRouter>;
  prov: ReturnType<typeof createPartnerProvisioningRouter>;
  handoff: ReturnType<typeof createHandoffReceiptRouter>;
  ingest: ReturnType<typeof createIngestBatchRouter>;
  runtime: ReturnType<typeof createRuntimeDetectRouter>;
  selfc: ReturnType<typeof createSelfContinuityRouter>;
}

const handlersByDb = new WeakMap<SqlDatabase, KernelHandlers>();

/** Host-wired partner provisioning ports for the W2-B partner-onboarding saga (real ids only). */
export interface WaveBProvisioningPorts {
  readonly profile: BotProfilePort;
  readonly session: SessionProvisionPort;
  readonly membership: MembershipPort;
}

const waveBProvisioningPortsByDb = new WeakMap<SqlDatabase, WaveBProvisioningPorts>();

/**
 * Register the host's real provisioning ports for one control DB. `panel-routes.ts` calls this
 * when the panel handler is built; tests may call it directly. Without a registration the saga
 * still gets the explicit safe port below (throws → step fails → no fake success).
 */
export function setWaveBProvisioningPorts(
  db: SqlDatabase,
  ports: WaveBProvisioningPorts | null | undefined,
): void {
  if (ports) waveBProvisioningPortsByDb.set(db, ports);
  else waveBProvisioningPortsByDb.delete(db);
  // Cached routers read the WeakMap at call time below, so no handler rebuild is needed.
}

export function hasWaveBProvisioningPorts(db: SqlDatabase): boolean {
  return waveBProvisioningPortsByDb.has(db);
}

/** Explicit safe port: refuses rather than fabricating profile/session/membership creation before host wiring. */
async function unconfiguredProvisioningPort(): Promise<never> {
  throw new Error("PROVISIONING_PORT_NOT_CONFIGURED");
}

function getHandlers(db: SqlDatabase): KernelHandlers {
  const cached = handlersByDb.get(db);
  if (cached) return cached;
  const ingestLedger = new IngestBatchLedger(db);
  const handlers: KernelHandlers = {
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
    prov: createPartnerProvisioningRouter({
      saga: new PartnerOnboardingSaga(db, {
        profile: {
          createProfile: (input) =>
            waveBProvisioningPortsByDb.get(db)?.profile.createProfile(input) ?? unconfiguredProvisioningPort(),
        },
        session: {
          ensureSession: (input) =>
            waveBProvisioningPortsByDb.get(db)?.session.ensureSession(input) ?? unconfiguredProvisioningPort(),
        },
        membership: {
          ensureMembership: (input) =>
            waveBProvisioningPortsByDb.get(db)?.membership.ensureMembership(input) ?? unconfiguredProvisioningPort(),
        },
      }),
      preview: new RuntimePlacementPreview(db),
    }),
    handoff: createHandoffReceiptRouter({
      store: new HandoffReceiptStore(db),
      guard: new SteeringLoopGuard(db),
    }),
    ingest: createIngestBatchRouter({
      ledger: ingestLedger,
      service: new IngestBatchService(ingestLedger),
    }),
    runtime: createRuntimeDetectRouter({
      catalog: new RuntimeCatalogService(db),
      assist: new PartnerAssistService(db),
    }),
    selfc: createSelfContinuityRouter({ store: new SelfContinuityStore(db) }),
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
  const pathForKernel = pathname.startsWith("/superfish/api/v3")
    ? rawUrl
    : pathname.startsWith("/v3")
      ? `/superfish/api${rawUrl}`
      : rawUrl;
  const normPath = pathForKernel.split("?")[0] ?? pathForKernel;

  const kind = matchesPrefix(normPath, ORCHESTRATION_PREFIX) ? "orch"
    : matchesPrefix(normPath, BACKUP_RESTORE_ROUTE_PREFIX) ? "backup"
    : matchesPrefix(normPath, CAPABILITY_CATALOG_PREFIX) ? "cap"
    : matchesPrefix(normPath, TRUTH_PROVENANCE_PREFIX) ? "truth"
    : matchesPrefix(normPath, PROVISIONING_PREFIX) ? "prov"
    : matchesPrefix(normPath, HANDOFF_RECEIPT_ROUTE_PREFIX) ? "handoff"
    : matchesPrefix(normPath, INGEST_BATCHES_PREFIX) ? "ingest"
    : matchesPrefix(normPath, RUNTIME_DETECT_PREFIX) ? "runtime"
    : matchesPrefix(normPath, SELF_CONTINUITY_PREFIX) ? "selfc"
    : null;
  if (!kind) return false;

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
    const res = await (kind === "orch" ? h.orch(reqPayload)
      : kind === "backup" ? h.backup(reqPayload)
      : kind === "cap" ? h.cap(reqPayload)
      : kind === "truth" ? h.truth(reqPayload)
      : kind === "prov" ? h.prov(reqPayload)
      : kind === "handoff" ? h.handoff(reqPayload)
      : kind === "ingest" ? h.ingest(reqPayload)
      : kind === "runtime" ? h.runtime(reqPayload)
      : h.selfc(reqPayload));
    writeJson(rctx.res, res.status, res.body);
  } catch {
    writeJson(rctx.res, 500, { ok: false, data: null, error: { code: "INTERNAL_ERROR", message: "暂时无法处理，请稍后重试" } });
  }
  return true;
}
