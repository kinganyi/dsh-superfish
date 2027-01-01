/**
 * Corpus v3 Governance & Managed Storage Relocation / Self-Healing HTTP Routes
 * (`src/host/routes/corpus-storage-routes.ts`).
 */
import type {
  BackfillProgressView,
  CorpusAccessAction,
  CorpusAdapterId,
  CorpusAdapterStatusView,
  CorpusIngestTokenChannelKind,
  CorpusStorageOverview,
} from "../../domain/corpus-v3.ts";
import type { ManagedStorageKind } from "../../domain/storage-location.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";

const VALID_ADAPTER_IDS = new Set<CorpusAdapterId>([
  "dsh",
  "workbuddy",
  "antigravity",
  "zcode",
  "codex",
  "claude",
  "cli_executor",
  "protocol_bot",
  "im_channel",
]);

const VALID_CORPUS_ACTIONS = new Set<CorpusAccessAction>([
  "search",
  "read",
  "triage_pull",
  "distill_pull",
  "inject",
  "provenance",
  "export",
]);

export async function tryHandleCorpusStorageRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath, seg, sp, isOwner, deps } = rctx;

  // ── v2.5 Corpus v3 Governance, Tiering, Backfill, Tokens & Audit API ──
  if (method === "GET" && subpath === "/corpus/overview") {
    const statsRes = deps.engine.getCorpusStorageStats();
    if (!statsRes.ok) {
      await rctx.respondDomain(statsRes);
      return true;
    }
    const liveAdapters: readonly CorpusAdapterStatusView[] =
      deps.backfillScheduler?.getAdapterStatuses() ?? [];
    const persistedRes = deps.engine.listAdapterStates();
    const persistedById = new Map(
      (persistedRes.ok ? persistedRes.data : []).map((row) => [row.adapterId, row]),
    );
    const adapters: CorpusAdapterStatusView[] = liveAdapters.map((a) => {
      const saved = persistedById.get(a.adapterId);
      return {
        ...a,
        sessionsTracked: Math.max(a.sessionsTracked, saved?.sessionsTracked ?? 0),
        segmentsIngested: Math.max(a.segmentsIngested, saved?.segmentsIngested ?? 0),
        lastSyncAt: a.lastSyncAt ?? saved?.lastSyncAt ?? null,
      };
    });
    const emptyProgress: BackfillProgressView = {
      running: false,
      totalFiles: 0,
      processedFiles: 0,
      totalSegmentsAdded: 0,
      currentAdapter: null,
      currentFile: null,
      startedAt: null,
      updatedAt: null,
      lastCompletedAt: null,
      lastError: null,
    };
    const overview: CorpusStorageOverview = {
      corpusRoot: statsRes.data.corpusRoot,
      hotDbPath: statsRes.data.hotDbPath,
      hotDbBytes: statsRes.data.hotDbBytes,
      hotMaxBytes: statsRes.data.hotMaxBytes,
      hotUsageRatio: statsRes.data.hotUsageRatio,
      dialogueSegments: statsRes.data.dialogueSegments,
      toolSummarySegments: statsRes.data.toolSummarySegments,
      totalSessions: statsRes.data.totalSessions,
      coldVolumes: statsRes.data.coldVolumes,
      missingVolumesCount: statsRes.data.missingVolumesCount,
      degradedCount: statsRes.data.degradedCount,
      tombstonesCount: statsRes.data.tombstonesCount,
      tieringConfig: statsRes.data.tieringConfig,
      adapters,
      backfill: deps.backfillScheduler?.getProgress() ?? emptyProgress,
    };
    rctx.sendJson(200, true, overview, null);
    return true;
  }

  if (method === "POST" && subpath === "/corpus/backfill/trigger") {
    if (!rctx.requireOwner()) return true;
    if (!deps.backfillScheduler) {
      rctx.sendJson(503, false, null, { code: "BACKFILL_UNAVAILABLE", message: "后台语料补采调度器未挂载" });
      return true;
    }
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const adapterIds = Array.isArray(b.adapterIds)
      ? b.adapterIds
          .map((v) => String(v).trim() as CorpusAdapterId)
          .filter((id) => VALID_ADAPTER_IDS.has(id))
      : undefined;
    const maxAgeDays =
      b.maxAgeDays === null
        ? null
        : typeof b.maxAgeDays === "number" && Number.isFinite(b.maxAgeDays)
          ? b.maxAgeDays
          : undefined;

    if (b.wait === true) {
      // v2.6: an explicit user action is `manual` — it must never be deferred by panel-activity
      // yielding (only the periodic/startup `auto` rounds step aside for the UI).
      const summary = await deps.backfillScheduler.triggerBackfillNow(adapterIds, {
        maxAgeDays,
        runKind: "manual",
      });
      rctx.sendJson(200, true, {
        triggered: summary.skippedReason === null,
        summary,
        progress: deps.backfillScheduler.getProgress(),
      }, null);
      return true;
    }
    if (deps.backfillScheduler.isRunning()) {
      rctx.sendJson(200, true, {
        triggered: false,
        skippedReason: "already_running",
        progress: deps.backfillScheduler.getProgress(),
      }, null);
      return true;
    }
    void deps.backfillScheduler
      .triggerBackfillNow(adapterIds, { maxAgeDays, runKind: "manual" })
      .catch(() => {});
    rctx.sendJson(202, true, { triggered: true, progress: deps.backfillScheduler.getProgress() }, null);
    return true;
  }

  if (
    method === "POST"
    && seg.length === 3
    && seg[0] === "corpus"
    && seg[1] === "adapters"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const adapterId = seg[2]! as CorpusAdapterId;
    if (!VALID_ADAPTER_IDS.has(adapterId)) {
      rctx.sendJson(400, false, null, { code: "INVALID_ADAPTER_ID", message: `未知适配器标识：${seg[2]!}` });
      return true;
    }
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    if (typeof b.enabled === "boolean") {
      deps.backfillScheduler?.setAdapterEnabled(adapterId, b.enabled);
    }
    const customPaths = Array.isArray(b.customPaths)
      ? b.customPaths.map((p) => String(p).trim()).filter(Boolean)
      : undefined;
    if (customPaths && deps.backfillScheduler) {
      deps.backfillScheduler.updateConfig({
        customPaths: { [adapterId]: customPaths },
      });
    }
    const live = deps.backfillScheduler?.getAdapterStatuses().find((a) => a.adapterId === adapterId);
    const saved = deps.engine.upsertAdapterState({
      adapterId,
      displayName: typeof b.displayName === "string" && b.displayName.trim() ? b.displayName.trim() : (live?.displayName ?? adapterId),
      channelKind: typeof b.channelKind === "string" && b.channelKind.trim() ? b.channelKind.trim() : (live?.channelKind ?? "host_native"),
      enabled: typeof b.enabled === "boolean" ? b.enabled : live?.enabled,
      config: {
        ...(b.config && typeof b.config === "object" && !Array.isArray(b.config)
          ? (b.config as Record<string, unknown>)
          : {}),
        ...(customPaths ? { customPaths } : {}),
      },
      status: live?.status,
      lastSyncAt: live?.lastSyncAt,
      lastError: live?.lastError ?? undefined,
      sessionsTracked: live?.sessionsTracked,
      segmentsIngested: live?.segmentsIngested,
    });
    await rctx.respondDomain(saved);
    return true;
  }

  if (method === "POST" && subpath === "/corpus/tiering") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const action = typeof b.action === "string" ? b.action.trim() : "save";
    const actor = rctx.actorFromBody(b, isOwner);

    if (action === "fold_tools") {
      if (!deps.corpusIngestClient) {
        rctx.sendJson(503, false, null, { code: "CORPUS_INGEST_UNAVAILABLE", message: "实时语料写入管线未挂载" });
        return true;
      }
      const curCfg = deps.engine.getCorpusTieringConfig();
      const retentionDays =
        typeof b.toolSummaryRetentionDays === "number" && Number.isFinite(b.toolSummaryRetentionDays)
          ? b.toolSummaryRetentionDays
          : (curCfg.ok ? curCfg.data.toolSummaryRetentionDays : 90);
      const result = await deps.corpusIngestClient.foldExpiredToolSummaries(retentionDays);
      rctx.sendJson(200, true, { action: "fold_tools", result }, null);
      return true;
    }

    if (action === "roll_volume") {
      if (!deps.corpusIngestClient) {
        rctx.sendJson(503, false, null, { code: "CORPUS_INGEST_UNAVAILABLE", message: "实时语料写入管线未挂载" });
        return true;
      }
      const curCfg = deps.engine.getCorpusTieringConfig();
      const result = await deps.corpusIngestClient.rollColdVolume(
        curCfg.ok ? curCfg.data : undefined,
        { force: b.force === true },
      );
      rctx.sendJson(200, true, { action: "roll_volume", result }, null);
      return true;
    }

    const saved = deps.engine.updateCorpusTieringConfig(
      {
        ...(typeof b.hotRetentionDays === "number" ? { hotRetentionDays: b.hotRetentionDays } : {}),
        ...(typeof b.hotMaxBytes === "number" ? { hotMaxBytes: b.hotMaxBytes } : {}),
        ...(typeof b.toolSummaryRetentionDays === "number"
          ? { toolSummaryRetentionDays: b.toolSummaryRetentionDays }
          : {}),
        ...(typeof b.includeReasoning === "boolean" ? { includeReasoning: b.includeReasoning } : {}),
      },
      actor,
      rctx.panelAttribution(isOwner, actor),
    );
    if (saved.ok) {
      deps.backfillScheduler?.updateConfig({ includeReasoning: saved.data.includeReasoning });
    }
    await rctx.respondDomain(saved);
    return true;
  }

  if (method === "GET" && subpath === "/corpus/tokens") {
    if (!rctx.requireOwner()) return true;
    await rctx.respondDomain(deps.engine.listIngestTokens());
    return true;
  }

  if (method === "POST" && subpath === "/corpus/tokens") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const channelKind = (["protocol_bot", "im_channel", "cli_executor"].includes(String(b.channelKind))
      ? String(b.channelKind)
      : "protocol_bot") as CorpusIngestTokenChannelKind;
    await rctx.respondDomain(
      deps.engine.createIngestToken(
        {
          name: String(b.name ?? ""),
          botId: typeof b.botId === "string" && b.botId.trim() ? b.botId.trim() : null,
          channelKind,
          allowedHosts: Array.isArray(b.allowedHosts) ? b.allowedHosts.map(String) : undefined,
          scopes: Array.isArray(b.scopes) ? b.scopes.map(String) : undefined,
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
      201,
    );
    return true;
  }

  if (
    method === "DELETE"
    && seg.length === 3
    && seg[0] === "corpus"
    && seg[1] === "tokens"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    await rctx.respondDomain(
      deps.engine.revokeIngestToken(seg[2]!, "owner", rctx.panelAttribution(isOwner, "owner")),
    );
    return true;
  }

  if (method === "GET" && subpath === "/corpus/access-logs") {
    if (!rctx.requireOwner()) return true;
    const limit = Number(sp.get("limit") ?? 100);
    const rawAction = sp.get("action") ?? "";
    const action = VALID_CORPUS_ACTIONS.has(rawAction as CorpusAccessAction)
      ? (rawAction as CorpusAccessAction)
      : undefined;
    await rctx.respondDomain(
      deps.engine.listCorpusAccessLogs(Number.isFinite(limit) ? limit : 100, {
        actorId: sp.get("actorId") ?? undefined,
        botId: sp.get("botId") ?? undefined,
        action,
      }),
    );
    return true;
  }

  if (
    method === "DELETE"
    && seg.length === 4
    && seg[0] === "corpus"
    && seg[1] === "sessions"
    && SAFE_ID_RE.test(seg[2]!)
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!rctx.requireOwner()) return true;
    if (!deps.corpusIngestClient) {
      rctx.sendJson(503, false, null, { code: "CORPUS_INGEST_UNAVAILABLE", message: "实时语料写入管线未挂载" });
      return true;
    }
    const bodyRes = await rctx.readJsonBodyOrReply();
    if (!bodyRes) return true;
    const actor = rctx.actorFromBody(bodyRes.body, isOwner);
    const reason =
      typeof bodyRes.body.reason === "string" && bodyRes.body.reason.trim()
        ? bodyRes.body.reason.trim()
        : "owner_deleted";
    const deleted = await deps.corpusIngestClient.deleteSessionWithTombstone(
      seg[2]!,
      seg[3]!,
      reason,
      actor,
    );
    rctx.sendJson(200, true, { host: seg[2]!, sessionId: seg[3]!, ...deleted }, null);
    return true;
  }

  // ── v2.5 Managed Storage Locations, Relocation & Disk Self-Healing API ─
  if (method === "GET" && subpath === "/storage/locations") {
    if (!rctx.requireOwner()) return true;
    const locRes = deps.engine.getStorageLocations();
    if (!locRes.ok) {
      await rctx.respondDomain(locRes);
      return true;
    }
    const activeRes = deps.engine.getActiveStorageRelocationJob();
    const historyRes = deps.engine.listStorageRelocationJobs(20);
    rctx.sendJson(200, true, {
      locations: locRes.data,
      activeJob: activeRes.ok ? activeRes.data : null,
      history: historyRes.ok ? historyRes.data : [],
    }, null);
    return true;
  }

  if (method === "POST" && subpath === "/storage/relocate/preflight") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    if (b.kind !== "corpus" && b.kind !== "vault") {
      rctx.sendJson(400, false, null, { code: "INVALID_STORAGE_KIND", message: "kind 必须为 corpus 或 vault" });
      return true;
    }
    await rctx.respondDomain(
      deps.engine.preflightStorageRelocation(b.kind as ManagedStorageKind, String(b.targetPath ?? "")),
    );
    return true;
  }

  if (method === "POST" && subpath === "/storage/relocate/start") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    if (b.kind !== "corpus" && b.kind !== "vault") {
      rctx.sendJson(400, false, null, { code: "INVALID_STORAGE_KIND", message: "kind 必须为 corpus 或 vault" });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    const startedRes = deps.engine.startStorageRelocation(
      {
        kind: b.kind as ManagedStorageKind,
        targetPath: String(b.targetPath ?? ""),
        cleanupSource: b.cleanupSource === true,
        actorId: actor,
      },
      rctx.panelAttribution(isOwner, actor),
    );
    if (!startedRes.ok) {
      const status = startedRes.code === "RELOCATION_IN_PROGRESS" ? 409 : 400;
      rctx.sendJson(status, false, null, { code: startedRes.code, message: startedRes.message });
      return true;
    }
    if (startedRes.effects.length > 0) {
      await deps.outbox.flush(startedRes.effects);
    }
    rctx.sendJson(202, true, { jobId: startedRes.data.jobId, job: startedRes.data }, null);
    return true;
  }

  if (
    method === "GET"
    && seg.length === 4
    && seg[0] === "storage"
    && seg[1] === "relocate"
    && seg[2] === "jobs"
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!rctx.requireOwner()) return true;
    await rctx.respondDomain(deps.engine.getStorageRelocationJob(seg[3]!));
    return true;
  }

  if (method === "GET" && subpath === "/storage/reconcile") {
    if (!rctx.requireOwner()) return true;
    // v2.6: the reconcile report is cached for a 60 s soft TTL keyed by `(memoryGen, corpusGen)`;
    // `?force=1` (the "重新检查磁盘" button) bypasses the TTL and probes the live filesystem.
    const force = rctx.sp.get("force") === "1";
    const reportRes = deps.engine.reconcileManagedStorage({ force });
    if (!reportRes.ok) {
      await rctx.respondDomain(reportRes);
      return true;
    }
    const missingRes = deps.engine.listMissingVaultDocs();
    rctx.sendJson(200, true, {
      report: reportRes.data,
      missingVaultDocs: missingRes.ok ? missingRes.data : [],
    }, null);
    return true;
  }

  if (
    method === "POST"
    && seg.length === 5
    && seg[0] === "storage"
    && seg[1] === "vault"
    && seg[2] === "missing"
    && seg[4] === "restore"
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const bodyRes = await rctx.readJsonBodyOrReply();
    if (!bodyRes) return true;
    const actor = rctx.actorFromBody(bodyRes.body, isOwner);
    await rctx.respondDomain(
      deps.engine.restoreMissingVaultDoc(seg[3]!, actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (
    method === "POST"
    && seg.length === 5
    && seg[0] === "storage"
    && seg[1] === "vault"
    && seg[2] === "missing"
    && seg[4] === "confirm-delete"
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const bodyRes = await rctx.readJsonBodyOrReply();
    if (!bodyRes) return true;
    const actor = rctx.actorFromBody(bodyRes.body, isOwner);
    const reason =
      typeof bodyRes.body.reason === "string" && bodyRes.body.reason.trim()
        ? bodyRes.body.reason.trim()
        : "user_confirmed_delete";
    await rctx.respondDomain(
      deps.engine.confirmDeleteMissingVaultDoc(seg[3]!, reason, actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (method === "POST" && subpath === "/storage/vault/rebind-root") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.rebindMissingVaultRoot(
        String(b.rootFingerprint ?? ""),
        String(b.newRootPath ?? ""),
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  return false;
}
