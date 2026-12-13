/**
 * M5 Storage Delegate — Corpus Governance (`sf_corpus_access_log`, `sf_corpus_ingest_tokens`,
 * `sf_corpus_adapters`).
 *
 * Extracted from `m4-decision-evolution-store.ts` to keep DecisionHub/Evolution & Analysis
 * cleanly separated from Corpus v3 access audit, external ingest token auth, and adapter registry.
 *
 * Layer 1 boundary invariants:
 *  - NEVER imports `node:sqlite`, `@deepseek-ai/*`, `../host/*`, or `../client/*`.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type {
  CorpusAccessAction,
  CorpusAccessLogView,
  CorpusAdapterStateRow,
  CorpusIngestTokenChannelKind,
  CorpusIngestTokenView,
  CorpusPrivacyTier,
  CreatedCorpusIngestToken,
} from "../domain/corpus-v3.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import type { SqlDatabase } from "./sqlite-engine.ts";
import { parseJsonSafe, strOrNull } from "./store-helpers.ts";

export type { CorpusAdapterStateRow };

export class M5CorpusGovernanceStore {
  private readonly controlDb: SqlDatabase;

  constructor(controlDb: SqlDatabase) {
    this.controlDb = controlDb;
  }

  private mapCorpusAccessLogRow(r: Record<string, unknown>): CorpusAccessLogView {
    const rawTier = String(r.privacy_tier ?? "owner_private");
    const privacyTier: CorpusPrivacyTier =
      rawTier === "project_shared" || rawTier === "external_shared" ? rawTier : "owner_private";
    return {
      accessId: String(r.access_id),
      actorKind: String(r.actor_kind),
      actorId: String(r.actor_id),
      botId: strOrNull(r.bot_id),
      sessionUid: strOrNull(r.session_uid),
      action: String(r.action) as CorpusAccessAction,
      targetKind: String(r.target_kind),
      targetRef: String(r.target_ref),
      privacyTier,
      decision: String(r.decision) === "deny" ? "deny" : "allow",
      reason: String(r.reason ?? ""),
      createdAt: String(r.created_at),
    };
  }

  recordCorpusAccess(input: {
    readonly actorKind: string;
    readonly actorId: string;
    readonly botId?: string | null;
    readonly sessionUid?: string | null;
    readonly action: CorpusAccessAction;
    readonly targetKind: string;
    readonly targetRef: string;
    readonly privacyTier?: CorpusPrivacyTier;
    readonly decision: "allow" | "deny";
    readonly reason?: string;
  }): CorpusAccessLogView {
    const accessId = nextId("corpusAccess");
    const now = nowIso();
    const privacyTier: CorpusPrivacyTier = input.privacyTier ?? "owner_private";
    this.controlDb
      .prepare(
        `INSERT INTO sf_corpus_access_log
         (access_id, actor_kind, actor_id, bot_id, session_uid, action, target_kind, target_ref, privacy_tier, decision, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        accessId,
        input.actorKind.trim() || "unknown",
        input.actorId.trim() || "unknown",
        input.botId ?? null,
        input.sessionUid ?? null,
        input.action,
        input.targetKind.trim() || "corpus_segment",
        input.targetRef.trim() || "",
        privacyTier,
        input.decision,
        (input.reason ?? "").trim(),
        now,
      );
    const row = this.controlDb.prepare("SELECT * FROM sf_corpus_access_log WHERE access_id = ?").get(accessId)!;
    return this.mapCorpusAccessLogRow(row);
  }

  listCorpusAccessLogs(
    limit: number = 100,
    filter?: {
      readonly actorId?: string;
      readonly botId?: string;
      readonly action?: CorpusAccessAction;
    },
  ): readonly CorpusAccessLogView[] {
    const conds: string[] = [];
    const sqlParams: unknown[] = [];
    if (filter?.actorId && filter.actorId.trim().length > 0) {
      conds.push("actor_id = ?");
      sqlParams.push(filter.actorId.trim());
    }
    if (filter?.botId && filter.botId.trim().length > 0) {
      conds.push("bot_id = ?");
      sqlParams.push(filter.botId.trim());
    }
    if (filter?.action) {
      conds.push("action = ?");
      sqlParams.push(filter.action);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    sqlParams.push(safeLimit);
    return this.controlDb
      .prepare(`SELECT * FROM sf_corpus_access_log ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...sqlParams)
      .map((r) => this.mapCorpusAccessLogRow(r));
  }

  private mapIngestTokenRow(r: Record<string, unknown>): CorpusIngestTokenView {
    return {
      tokenId: String(r.token_id),
      name: String(r.name),
      botId: strOrNull(r.bot_id),
      channelKind: String(r.channel_kind) as CorpusIngestTokenChannelKind,
      allowedHosts: parseJsonSafe<string[]>(r.allowed_hosts_json, ["*"]),
      tokenPrefix: String(r.token_prefix),
      scopes: parseJsonSafe<string[]>(r.scopes_json, ["corpus.ingest"]),
      enabled: Number(r.enabled ?? 0) === 1,
      lastUsedAt: strOrNull(r.last_used_at),
      createdAt: String(r.created_at),
      revokedAt: strOrNull(r.revoked_at),
    };
  }

  /**
   * Creates a new external corpus ingest token (`sfct_<random>`).
   * Persists ONLY `token_prefix` and `token_sha256` (NEVER plaintext!).
   * Returns `plainToken` ONCE in the creation receipt.
   */
  createIngestToken(input: {
    readonly name: string;
    readonly botId?: string | null;
    readonly channelKind: CorpusIngestTokenChannelKind;
    readonly allowedHosts?: readonly string[];
    readonly scopes?: readonly string[];
    readonly createdBy: string;
  }): CreatedCorpusIngestToken {
    const cleanName = input.name.trim();
    if (!cleanName) {
      throw new Error("INVALID_TOKEN_NAME: 令牌名称不能为空");
    }
    const tokenId = nextId("ingestToken");
    const plainToken = `sfct_${randomBytes(24).toString("hex")}`;
    const tokenPrefix = plainToken.slice(0, 12);
    const tokenSha256 = sha256Hex(plainToken);
    const allowedHosts =
      input.allowedHosts && input.allowedHosts.length > 0
        ? input.allowedHosts.map((h) => h.trim()).filter(Boolean)
        : ["*"];
    const scopes =
      input.scopes && input.scopes.length > 0
        ? input.scopes.map((s) => s.trim()).filter(Boolean)
        : ["corpus.ingest"];
    const now = nowIso();

    this.controlDb
      .prepare(
        `INSERT INTO sf_corpus_ingest_tokens
         (token_id, name, bot_id, channel_kind, allowed_hosts_json, token_prefix, token_sha256, scopes_json, enabled, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        tokenId,
        cleanName,
        input.botId ?? null,
        input.channelKind,
        JSON.stringify(allowedHosts),
        tokenPrefix,
        tokenSha256,
        JSON.stringify(scopes),
        input.createdBy.trim() || "owner",
        now,
      );

    const row = this.controlDb.prepare("SELECT * FROM sf_corpus_ingest_tokens WHERE token_id = ?").get(tokenId)!;
    return {
      ...this.mapIngestTokenRow(row),
      plainToken,
    };
  }

  listIngestTokens(): readonly CorpusIngestTokenView[] {
    return this.controlDb
      .prepare("SELECT * FROM sf_corpus_ingest_tokens ORDER BY created_at DESC")
      .all()
      .map((r) => this.mapIngestTokenRow(r));
  }

  revokeIngestToken(tokenId: string): CorpusIngestTokenView | null {
    const now = nowIso();
    const info = this.controlDb
      .prepare(
        `UPDATE sf_corpus_ingest_tokens
         SET enabled = 0, revoked_at = COALESCE(revoked_at, ?)
         WHERE token_id = ?`,
      )
      .run(now, tokenId);
    if (Number(info.changes ?? 0) === 0) return null;
    const row = this.controlDb.prepare("SELECT * FROM sf_corpus_ingest_tokens WHERE token_id = ?").get(tokenId);
    return row ? this.mapIngestTokenRow(row) : null;
  }

  verifyIngestToken(
    plainToken: string,
    options?: { readonly host?: string; readonly requiredScope?: string },
  ):
    | { readonly ok: true; readonly token: CorpusIngestTokenView }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const trimmed = typeof plainToken === "string" ? plainToken.trim() : "";
    if (!trimmed.startsWith("sfct_") || trimmed.length < 16) {
      return { ok: false, code: "INVALID_TOKEN", message: "无效的收录令牌格式" };
    }
    const candidateHash = sha256Hex(trimmed);
    const row = this.controlDb
      .prepare("SELECT * FROM sf_corpus_ingest_tokens WHERE token_sha256 = ? LIMIT 1")
      .get(candidateHash);
    if (!row) {
      return { ok: false, code: "TOKEN_NOT_FOUND", message: "未匹配到有效的收录令牌" };
    }
    const storedBuf = Buffer.from(String(row.token_sha256), "utf8");
    const candBuf = Buffer.from(candidateHash, "utf8");
    if (storedBuf.length !== candBuf.length || !timingSafeEqual(storedBuf, candBuf)) {
      return { ok: false, code: "TOKEN_MISMATCH", message: "令牌校验未通过" };
    }
    if (Number(row.enabled ?? 0) !== 1 || row.revoked_at !== null) {
      return { ok: false, code: "TOKEN_REVOKED", message: "该收录令牌已被吊销或停用" };
    }

    const view = this.mapIngestTokenRow(row);
    if (options?.host && options.host.trim().length > 0) {
      const host = options.host.trim();
      const hostAllowed = view.allowedHosts.includes("*") || view.allowedHosts.includes(host);
      if (!hostAllowed) {
        return { ok: false, code: "TOKEN_HOST_FORBIDDEN", message: `该令牌未授权写入来源宿主「${host}」` };
      }
    }
    if (options?.requiredScope && options.requiredScope.trim().length > 0) {
      const reqScope = options.requiredScope.trim();
      const scopeAllowed = view.scopes.includes("*") || view.scopes.includes(reqScope);
      if (!scopeAllowed) {
        return { ok: false, code: "TOKEN_SCOPE_FORBIDDEN", message: `该令牌缺少权限范围「${reqScope}」` };
      }
    }

    const now = nowIso();
    this.controlDb
      .prepare("UPDATE sf_corpus_ingest_tokens SET last_used_at = ? WHERE token_id = ?")
      .run(now, view.tokenId);

    return { ok: true, token: { ...view, lastUsedAt: now } };
  }

  private mapAdapterStateRow(r: Record<string, unknown>): CorpusAdapterStateRow {
    return {
      adapterId: String(r.adapter_id),
      displayName: String(r.display_name),
      channelKind: String(r.channel_kind),
      enabled: Number(r.enabled ?? 1) === 1,
      config: parseJsonSafe<Record<string, unknown>>(r.config_json, {}),
      status: String(r.status ?? "idle"),
      lastSyncAt: strOrNull(r.last_sync_at),
      lastError: String(r.last_error ?? ""),
      sessionsTracked: Number(r.sessions_tracked ?? 0),
      segmentsIngested: Number(r.segments_ingested ?? 0),
      updatedAt: String(r.updated_at),
    };
  }

  upsertAdapterState(input: {
    readonly adapterId: string;
    readonly displayName: string;
    readonly channelKind: string;
    readonly enabled?: boolean;
    readonly config?: Record<string, unknown>;
    readonly status?: string;
    readonly lastSyncAt?: string | null;
    readonly lastError?: string;
    readonly sessionsTracked?: number;
    readonly segmentsIngested?: number;
  }): CorpusAdapterStateRow {
    const now = nowIso();
    const existing = this.controlDb
      .prepare("SELECT * FROM sf_corpus_adapters WHERE adapter_id = ?")
      .get(input.adapterId);
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing ? Number(existing.enabled ?? 1) : 1;
    const configJson =
      input.config !== undefined
        ? JSON.stringify(input.config)
        : existing
          ? String(existing.config_json ?? "{}")
          : "{}";
    const status = input.status ?? (existing ? String(existing.status ?? "idle") : "idle");
    const lastSyncAt = input.lastSyncAt !== undefined ? input.lastSyncAt : existing ? strOrNull(existing.last_sync_at) : null;
    const lastError = input.lastError !== undefined ? input.lastError : existing ? String(existing.last_error ?? "") : "";
    const sessionsTracked =
      input.sessionsTracked !== undefined
        ? Math.max(0, Math.floor(input.sessionsTracked))
        : existing
          ? Number(existing.sessions_tracked ?? 0)
          : 0;
    const segmentsIngested =
      input.segmentsIngested !== undefined
        ? Math.max(0, Math.floor(input.segmentsIngested))
        : existing
          ? Number(existing.segments_ingested ?? 0)
          : 0;

    this.controlDb
      .prepare(
        `INSERT INTO sf_corpus_adapters
         (adapter_id, display_name, channel_kind, enabled, config_json, status, last_sync_at, last_error, sessions_tracked, segments_ingested, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(adapter_id) DO UPDATE SET
           display_name = excluded.display_name,
           channel_kind = excluded.channel_kind,
           enabled = excluded.enabled,
           config_json = excluded.config_json,
           status = excluded.status,
           last_sync_at = excluded.last_sync_at,
           last_error = excluded.last_error,
           sessions_tracked = excluded.sessions_tracked,
           segments_ingested = excluded.segments_ingested,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.adapterId.trim(),
        input.displayName.trim() || input.adapterId.trim(),
        input.channelKind.trim() || "host_native",
        enabled,
        configJson,
        status,
        lastSyncAt,
        lastError,
        sessionsTracked,
        segmentsIngested,
        now,
      );

    const row = this.controlDb.prepare("SELECT * FROM sf_corpus_adapters WHERE adapter_id = ?").get(input.adapterId.trim())!;
    return this.mapAdapterStateRow(row);
  }

  listAdapterStates(): readonly CorpusAdapterStateRow[] {
    return this.controlDb
      .prepare("SELECT * FROM sf_corpus_adapters ORDER BY adapter_id ASC")
      .all()
      .map((r) => this.mapAdapterStateRow(r));
  }
}
