/**
 * Search, 2-Hop Provenance, Memories, Personal Vault, Inject Preview & Push Evaluate HTTP Routes
 * (`src/host/routes/memory-vault-routes.ts`).
 */
import {
  isValidMemoryLinkRel,
  normalizeBrainGraphDepth,
} from "../../domain/cognitive-graph.ts";
import type { MemoryDecayClass } from "../../domain/memory-scope.ts";
import { validateVaultRelPath } from "../../domain/vault-edit.ts";
import type { ProvenanceNodeKind } from "../../domain/search-provenance.ts";
import type { DomainResult } from "../../domain/types.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";

const VALID_PROVENANCE_KINDS: readonly ProvenanceNodeKind[] = [
  "memory",
  "vault_doc",
  "corpus_segment",
  "event",
  "doc",
  "function",
  "session",
  "project",
  "bot",
  "admission",
];

/** HTTP status for v3.1 vault editor / trash domain failures (carries `detail` as envelope data). */
function vaultErrorStatus(code: string): number {
  switch (code) {
    case "VAULT_CONFLICT":
    case "VAULT_DOC_EXISTS":
    case "VAULT_DOC_NOT_PRESENT":
    case "VAULT_DOC_NOT_MISSING":
    case "VAULT_FILE_MISSING":
    case "VAULT_FILE_UNSAFE":
    case "VAULT_TRASH_OCCUPIED":
    case "VAULT_TRASH_FILE_CORRUPT":
    case "VAULT_TRASH_FILE_UNSAFE":
    case "VAULT_TRASH_PATH_UNSAFE":
      return 409;
    case "INVALID_UTF8":
    case "VAULT_MIXED_EOL":
    case "BINARY_CONTENT":
      return 422;
    default:
      return code.endsWith("NOT_FOUND") ? 404 : 400;
  }
}

async function respondVaultDomain<T>(
  rctx: RouteContext,
  result: DomainResult<T>,
  okStatus: number = 200,
): Promise<void> {
  if (result.ok) {
    await rctx.respondDomain(result, okStatus);
    return;
  }
  rctx.sendJson(vaultErrorStatus(result.code), false, result.detail ?? null, {
    code: result.code,
    message: result.message,
  });
}

export async function tryHandleMemoryVaultRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath, seg, sp, isOwner, deps } = rctx;

  if (method === "GET" && subpath === "/search") {
    const q = sp.get("q") ?? "";
    const caller = sp.get("caller") === "ai" ? "ai" : "human";
    if (caller === "ai" && !rctx.requireOwner()) return true;
    const includeCorpus = sp.get("includeCorpus") !== "0";
    const limit = Number(sp.get("limit") ?? 20);
    await rctx.respondDomain(
      deps.engine.searchFederated({
        query: q,
        caller,
        includeCorpus,
        scopeKind: sp.get("scopeKind") ?? undefined,
        scopeId: sp.get("scopeId") ?? undefined,
        limit: Number.isFinite(limit) ? limit : 20,
      }),
    );
    return true;
  }

  if (method === "GET" && seg.length === 3 && seg[0] === "provenance" && SAFE_ID_RE.test(seg[2]!)) {
    if (!VALID_PROVENANCE_KINDS.includes(seg[1]! as ProvenanceNodeKind)) {
      rctx.sendJson(400, false, null, { code: "INVALID_PROVENANCE_KIND", message: `Unsupported kind: ${seg[1]}` });
      return true;
    }
    await rctx.respondDomain(deps.engine.resolveProvenance2Hop(seg[1]! as ProvenanceNodeKind, seg[2]!));
    return true;
  }

  if (method === "GET" && subpath === "/memories") {
    const limit = Number(sp.get("limit") ?? 80);
    await rctx.respondDomain(
      deps.engine.listMemories({
        scopeKind: sp.get("scopeKind") ?? undefined,
        kind: sp.get("kind") ?? undefined,
        aiVisibleOnly: sp.get("aiVisibleOnly") === "1",
        limit: Number.isFinite(limit) ? limit : 80,
      }),
    );
    return true;
  }

  if (method === "POST" && subpath === "/memories") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const scopeKind = ["project", "role", "bot", "session"].includes(String(b.scopeKind))
      ? (String(b.scopeKind) as "project" | "role" | "bot" | "session")
      : "project";
    const kind = ["fact", "rule", "lesson", "procedure", "episode", "identity", "artifact", "preference"].includes(String(b.kind))
      ? (String(b.kind) as "fact" | "rule" | "lesson" | "procedure" | "episode" | "identity" | "artifact" | "preference")
      : "fact";
    const supersedesEntryId =
      typeof b.supersedesEntryId === "string" && b.supersedesEntryId.trim().length > 0
        ? b.supersedesEntryId.trim()
        : undefined;
    const sourceRefs = Array.isArray(b.sourceRefs) ? b.sourceRefs : undefined;
    const rawDecay = typeof b.decayClass === "string" ? b.decayClass.trim().toLowerCase() : "";
    const decayClass: MemoryDecayClass | undefined =
      rawDecay === "permanent" || rawDecay === "slow" || rawDecay === "fast"
        ? rawDecay
        : undefined;
    const attr = rctx.panelAttribution(isOwner, actor, "human_gate:memory.write");
    await rctx.respondDomain(
      deps.engine.writeMemory({
        scopeKind,
        scopeId: String(b.scopeId ?? "default"),
        kind,
        title: String(b.title ?? ""),
        body: String(b.body ?? ""),
        tags: Array.isArray(b.tags) ? b.tags.map(String) : [],
        aiVisible: b.aiVisible !== false,
        ...(supersedesEntryId ? { supersedesEntryId } : {}),
        ...(sourceRefs !== undefined ? { sourceRefs } : {}),
        ...(decayClass ? { decayClass } : {}),
        createdByKind: isOwner ? "human" : "worker",
        createdById: actor,
        origin: isOwner ? "human" : "import",
        attribution: {
          onBehalfOf: attr.attribution?.onBehalfOf ?? null,
          recordedBy: attr.attribution?.recordedBy ?? "panel:http",
          delegationRef: attr.attribution?.delegationRef ?? null,
        },
      }),
      201,
    );
    return true;
  }

  if (method === "POST" && subpath === "/memories/links") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const fromEntryId = typeof b.fromEntryId === "string" ? b.fromEntryId.trim() : "";
    const toEntryId = typeof b.toEntryId === "string" ? b.toEntryId.trim() : "";
    const rawRel = typeof b.rel === "string" ? b.rel.trim() : "";
    if (!fromEntryId || !toEntryId) {
      rctx.sendJson(400, false, null, {
        code: "INVALID_LINK_ENDPOINTS",
        message: "fromEntryId 与 toEntryId 均不能为空",
      });
      return true;
    }
    if (!isValidMemoryLinkRel(rawRel)) {
      rctx.sendJson(400, false, null, {
        code: "INVALID_MEMORY_LINK_REL",
        message: `不支持的记忆关联类型：${rawRel || "(empty)"}`,
      });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    const weight =
      typeof b.weight === "number" && Number.isFinite(b.weight)
        ? b.weight
        : undefined;
    await rctx.respondDomain(
      deps.engine.linkMemories({
        fromEntryId,
        toEntryId,
        rel: rawRel,
        ...(weight !== undefined ? { weight } : {}),
        createdBy: actor,
      }),
    );
    return true;
  }

  if (method === "GET" && subpath === "/graph/dual-brain") {
    const humanDepth = normalizeBrainGraphDepth(sp.get("humanDepth"), 1);
    const aiDepth = normalizeBrainGraphDepth(sp.get("aiDepth"), 1);
    const humanFocusId = sp.get("humanFocusId") ?? undefined;
    const aiFocusId = sp.get("aiFocusId") ?? undefined;
    const rawMax = sp.get("maxNodesPerSide");
    const parsedMax = rawMax !== null ? Number(rawMax) : undefined;
    await rctx.respondDomain(
      deps.engine.getDualBrainGraph({
        humanDepth,
        aiDepth,
        ...(humanFocusId ? { humanFocusId } : {}),
        ...(aiFocusId ? { aiFocusId } : {}),
        ...(parsedMax !== undefined && Number.isFinite(parsedMax) ? { maxNodesPerSide: parsedMax } : {}),
      }),
    );
    return true;
  }

  if (method === "POST" && subpath === "/graph/backfill-tags") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    await rctx.respondDomain(
      deps.engine.backfillVaultTags(actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (method === "POST" && subpath === "/graph/build-links") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.buildMemoryLinksBatch(
        {
          scopeKind: typeof b.scopeKind === "string" && b.scopeKind.trim() ? b.scopeKind.trim() : undefined,
          scopeId: typeof b.scopeId === "string" && b.scopeId.trim() ? b.scopeId.trim() : undefined,
          maxSemanticPerEntry:
            typeof b.maxSemanticPerEntry === "number" && Number.isFinite(b.maxSemanticPerEntry)
              ? b.maxSemanticPerEntry
              : undefined,
        },
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  if (method === "GET" && subpath === "/vault/tags") {
    const rawLimit = sp.get("limit");
    const parsedLimit = rawLimit !== null ? Number(rawLimit) : undefined;
    await rctx.respondDomain(
      deps.engine.listVaultTags(
        parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined,
      ),
    );
    return true;
  }

  if (method === "PATCH" && seg.length === 3 && seg[0] === "memories" && seg[2] === "visibility" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    await rctx.respondDomain(
      deps.engine.setMemoryAiVisible(seg[1]!, parsedBody.body.aiVisible === true, actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (method === "GET" && subpath === "/vault/docs") {
    const limit = Number(sp.get("limit") ?? 150);
    await rctx.respondDomain(
      deps.engine.listVaultDocs({
        query: sp.get("q") ?? undefined,
        aiVisibleOnly: sp.get("aiVisibleOnly") === "1",
        limit: Number.isFinite(limit) ? limit : 150,
      }),
    );
    return true;
  }

  if (method === "GET" && seg.length === 3 && seg[0] === "vault" && seg[1] === "docs" && SAFE_ID_RE.test(seg[2]!)) {
    await rctx.respondDomain(deps.engine.getVaultDocDetail(seg[2]!));
    return true;
  }

  // ── v3.1 Personal Knowledge Base editor & owner trash (ALL owner-only) ────
  if (method === "POST" && subpath === "/vault/docs") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    if (typeof b.relPath !== "string" || typeof b.content !== "string") {
      rctx.sendJson(400, false, null, {
        code: "INVALID_VAULT_DOC_INPUT",
        message: "relPath 与 content 均为必填字符串",
      });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    const res = deps.engine.createVaultDoc(
      { relPath: b.relPath, content: b.content, aiVisible: b.aiVisible !== false, actorId: actor },
      rctx.panelAttribution(isOwner, actor),
    );
    await respondVaultDomain(rctx, res, 201);
    return true;
  }

  if (
    method === "PUT"
    && seg.length === 4
    && seg[0] === "vault"
    && seg[1] === "docs"
    && seg[3] === "content"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const mode = b.mode === "source" || b.mode === "body" ? b.mode : null;
    if (!mode || typeof b.baseSha256 !== "string" || typeof b.content !== "string") {
      rctx.sendJson(400, false, null, {
        code: "INVALID_VAULT_EDIT_INPUT",
        message: '需要 { baseSha256, content, mode: "source" | "body" } 三个字段',
      });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    const res = deps.engine.updateVaultDocContent(
      seg[2]!,
      { baseSha256: b.baseSha256, content: b.content, mode },
      actor,
      rctx.panelAttribution(isOwner, actor),
    );
    await respondVaultDomain(rctx, res);
    return true;
  }

  if (
    method === "POST"
    && seg.length === 4
    && seg[0] === "vault"
    && seg[1] === "docs"
    && seg[3] === "trash"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const res = deps.engine.trashVaultDoc(
      seg[2]!,
      {
        ...(typeof b.baseSha256 === "string" && b.baseSha256.trim() ? { baseSha256: b.baseSha256.trim() } : {}),
        ...(typeof b.reason === "string" && b.reason.trim() ? { reason: b.reason.trim() } : {}),
      },
      actor,
      rctx.panelAttribution(isOwner, actor),
    );
    await respondVaultDomain(rctx, res);
    return true;
  }

  if (method === "GET" && subpath === "/vault/trash") {
    if (!rctx.requireOwner()) return true;
    await rctx.respondDomain(deps.engine.listVaultTrash());
    return true;
  }

  if (
    method === "POST"
    && seg.length === 4
    && seg[0] === "vault"
    && seg[1] === "trash"
    && seg[3] === "restore"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    const res = deps.engine.restoreVaultTrash(seg[2]!, actor, rctx.panelAttribution(isOwner, actor));
    await respondVaultDomain(rctx, res);
    return true;
  }

  if (
    method === "POST"
    && seg.length === 4
    && seg[0] === "vault"
    && seg[1] === "trash"
    && seg[3] === "purge"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const res = deps.engine.purgeVaultTrash(
      seg[2]!,
      {
        confirm: b.confirm === true,
        ...(typeof b.reason === "string" && b.reason.trim() ? { reason: b.reason.trim() } : {}),
      },
      actor,
      rctx.panelAttribution(isOwner, actor),
    );
    await respondVaultDomain(rctx, res);
    return true;
  }

  if (
    method === "PATCH"
    && seg.length === 4
    && seg[0] === "vault"
    && seg[1] === "docs"
    && seg[3] === "visibility"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    await rctx.respondDomain(
      deps.engine.setVaultDocAiVisible(seg[2]!, parsedBody.body.aiVisible === true, actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (method === "GET" && subpath === "/vault/broken-links") {
    await rctx.respondDomain(deps.engine.listVaultBrokenLinks());
    return true;
  }

  if (method === "GET" && subpath === "/vault/batches") {
    await rctx.respondDomain(deps.engine.listVaultImportBatches());
    return true;
  }

  if (method === "POST" && subpath === "/vault/ingest") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    const sourceKind = ["feishu", "markdown", "folder", "ai_ingest"].includes(String(b.sourceKind))
      ? (String(b.sourceKind) as "feishu" | "markdown" | "folder" | "ai_ingest")
      : "feishu";
    if (!Array.isArray(b.files) || (b.sourceLabel !== undefined && typeof b.sourceLabel !== 'string')
      || (b.sourceKind !== undefined && b.sourceKind !== sourceKind)) {
      rctx.sendJson(400, false, null, { code: 'INVALID_BATCH', message: '请检查导入来源与文件列表' });
      return true;
    }
    const files = [];
    for (const [index, f] of b.files.entries()) {
      if (!f || typeof f !== 'object' || Array.isArray(f) || typeof f.relPath !== 'string' || typeof f.content !== 'string'
        || (f.aiVisible !== undefined && typeof f.aiVisible !== 'boolean')) {
        rctx.sendJson(400, false, null, { code: 'INVALID_BATCH_FILE', message: `请检查 files[${index}] 的路径、正文和可见性` });
        return true;
      }
      files.push({ relPath: f.relPath, content: f.content, aiVisible: f.aiVisible });
    }
    if (b.strictConflictCheck === true && b.overwriteExisting !== true) {
      // ORANGE-3 修复：先用与存储层完全一致的 validateVaultRelPath 规范化（反斜杠 → /），且 fail-closed 绝不静默放行
      const memDb = (rctx.deps as { memoryDb?: { prepare: (sql: string) => { get: (...args: unknown[]) => unknown } } }).memoryDb;
      const conflicts: string[] = [];
      for (const f of files) {
        const pathCheck = validateVaultRelPath(f.relPath);
        if (!pathCheck.ok) {
          rctx.sendJson(400, false, null, { code: pathCheck.code || 'INVALID_VAULT_PATH', message: pathCheck.message || '导入文件路径不合法' });
          return true;
        }
        const cleanRel = pathCheck.relPath;
        if (memDb) {
          try {
            const row = memDb.prepare("SELECT rel_path FROM vault_doc WHERE lower(rel_path) = lower(?) AND presence = 'present' AND (root_fingerprint IN (SELECT root_fingerprint FROM vault_root WHERE status = 'active') OR NOT EXISTS (SELECT 1 FROM vault_root)) LIMIT 1").get(cleanRel) as { rel_path?: unknown } | undefined;
            if (row) conflicts.push(String(row.rel_path ?? cleanRel));
            continue;
          } catch {
            rctx.sendJson(503, false, null, { code: 'VAULT_IMPORT_CHECK_UNAVAILABLE', message: '读取知识库路径索引失败，已中止导入以防误覆盖同名文件' });
            return true;
          }
        }
        // 回退：正确读取 DomainResult.data；查不到可靠列表时 fail-closed
        try {
          // N-ORANGE-3 修复：回退查询把 cleanRel 作为 SQL LIKE 预筛下推（避免默认 limit 500 截断导致漏检 fail-open）
          const listFn = (deps.engine as unknown as { listVaultDocs?: (f?: { query?: string; limit?: number }) => { ok?: boolean; data?: Array<{ relPath?: string; presence?: string }> } }).listVaultDocs;
          const listed = typeof listFn === 'function' ? listFn.call(deps.engine, { query: cleanRel, limit: 2000 }) : null;
          if (listed && listed.ok === true && Array.isArray(listed.data) && listed.data.length < 2000) {
            const hit = listed.data.find(d => String(d?.relPath ?? '').toLowerCase() === cleanRel.toLowerCase() && (d.presence === undefined || d.presence === 'present'));
            if (hit) conflicts.push(String(hit.relPath));
            continue;
          }
          rctx.sendJson(503, false, null, { code: 'VAULT_IMPORT_CHECK_UNAVAILABLE', message: '无法核实同名冲突（缺少索引查询通道），已中止导入以防误覆盖' });
          return true;
        } catch {
          rctx.sendJson(503, false, null, { code: 'VAULT_IMPORT_CHECK_UNAVAILABLE', message: '冲突检查异常，已中止导入以防误覆盖' });
          return true;
        }
      }
      if (conflicts.length > 0) {
        rctx.sendJson(409, false, null, {
          code: 'VAULT_IMPORT_EXISTS_CONFIRM_REQUIRED',
          message: `同名文档已存在：${conflicts.join('、')}。覆盖会生成新版本且保留原有 AI 不可见设置，请勾选确认覆盖后重试。`,
        });
        return true;
      }
    }
    await rctx.respondDomain(
      deps.engine.ingestVaultBatch({
        sourceKind,
        sourceLabel: String(b.sourceLabel ?? "批量录入"),
        files,
        actorKind: attr.actorKind,
        actorId: actor,
        attribution: attr.attribution,
      }),
      201,
    );
    return true;
  }

  if (
    method === "POST"
    && seg.length === 4
    && seg[0] === "vault"
    && seg[1] === "batches"
    && seg[3] === "rollback"
    && SAFE_ID_RE.test(seg[2]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    await rctx.respondDomain(
      deps.engine.rollbackImportBatch(
        seg[2]!,
        String(parsedBody.body.reason ?? "owner_rollback"),
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  // Owner-gated inject preview (strictly zero DB side effects: recordAccess=false)
  if (method === "POST" && subpath === "/inject/preview") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    await rctx.respondDomain(
      deps.engine.assembleInjectContext({
        botId: String(b.botId ?? ""),
        projectId: typeof b.projectId === "string" ? b.projectId : null,
        sessionUid: typeof b.sessionUid === "string" ? b.sessionUid : null,
        query: typeof b.query === "string" ? b.query : undefined,
        maxMemories: typeof b.maxMemories === "number" ? b.maxMemories : 5,
        recordAccess: false,
      }),
    );
    return true;
  }

  // Owner-gated push evaluation (persists `mem_push_log` entries)
  if (method === "POST" && subpath === "/push/evaluate") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    await rctx.respondDomain(
      deps.engine.evaluatePushCandidates({
        sessionUid: typeof b.sessionUid === "string" ? b.sessionUid : undefined,
        projectId: typeof b.projectId === "string" ? b.projectId : null,
        query: typeof b.query === "string" ? b.query : undefined,
      }),
    );
    return true;
  }

  // v2.7 C2 (#5) — Human Gate #5: permanent forgetting of a memory (owner signature required).
  if (
    method === "POST"
    && seg.length === 3
    && seg[0] === "memories"
    && seg[2] === "forget"
    && SAFE_ID_RE.test(seg[1]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, `memory:${seg[1]!}`);
    await rctx.respondDomain(
      deps.engine.forgetMemory(
        seg[1]!,
        String(b.reason ?? ""),
        actor,
        {
          actorKind: attr.actorKind,
          humanApprovalVerified: attr.humanApprovalVerified,
          attribution: attr.attribution,
        },
      ),
    );
    return true;
  }

  // v2.7 C2 (#7) — destructive system intents (`sf_destructive_intents`). Owner-gated end to end:
  // a BOT may only file a `pending` intent through the engine, never approve it.
  if (method === "GET" && subpath === "/destructive-intents") {
    if (!rctx.requireOwner()) return true;
    const rawPhase = sp.get("phase") ?? "";
    const phase =
      rawPhase === "pending" || rawPhase === "deleted" || rawPhase === "failed"
        ? (rawPhase as "pending" | "deleted" | "failed")
        : undefined;
    const rawLimit = Number(sp.get("limit") ?? 50);
    await rctx.respondDomain(
      deps.engine.listDestructiveIntents({
        ...(phase ? { phase } : {}),
        limit: Number.isFinite(rawLimit) ? rawLimit : 50,
      }),
    );
    return true;
  }

  if (method === "POST" && subpath === "/destructive-intents") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    await rctx.respondDomain(
      deps.engine.createDestructiveIntent({
        subjectId: String(b.subjectId ?? ""),
        reason: String(b.reason ?? ""),
        requestedBy: actor,
        actorKind: attr.actorKind,
        attribution: attr.attribution,
      }),
      201,
    );
    return true;
  }

  if (
    method === "POST"
    && seg.length === 3
    && seg[0] === "destructive-intents"
    && seg[2] === "decide"
    && SAFE_ID_RE.test(seg[1]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const decision = String(b.decision ?? "");
    if (decision !== "approve" && decision !== "reject") {
      rctx.sendJson(400, false, null, {
        code: "INVALID_INTENT_DECISION",
        message: `decision 必须是 approve 或 reject（收到 ${decision || "(empty)"}）`,
      });
      return true;
    }
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, `destructive_intent:${seg[1]!}`);
    await rctx.respondDomain(
      deps.engine.decideDestructiveIntent({
        intentId: seg[1]!,
        decision,
        actorId: actor,
        note: typeof b.note === "string" ? b.note : undefined,
        actorKind: attr.actorKind,
        humanApprovalVerified: attr.humanApprovalVerified,
        attribution: attr.attribution,
      }),
    );
    return true;
  }

  return false;
}
