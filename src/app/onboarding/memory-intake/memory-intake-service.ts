/**
 * Onboarding phase-1 "memory intake" service.
 *
 * Reuse map:
 *  - Directory authorization + scanning: `createDirectoryGrants` / `analyzeIngestDirectory` (unchanged).
 *  - Run state machine + SQLite cursor: `sf_ingest_runs` driven by `IngestService` (`step`/`pause`/`resume`).
 *  - Vault writes: `engine.ingestVaultBatch` (the formal `/vault/ingest` transaction) with aiVisible
 *    enabled only for non-sensitive docs when the owner explicitly authorized AI analysis.
 *  - Memories: `engine.writeMemory` (only from real AI summaries; never fabricated).
 *  - Graph: vault tags/links written by the formal Vault ingest + provenance read from
 *    `engine.getVaultDocDetail`; optional `vault_analysis` batch via `pullNextAnalysisBatch` + `AnalysisRunner`.
 *
 * Extra durable state (no migration changes; CREATE TABLE IF NOT EXISTS like other onboarding stores):
 *  - `sf_memory_intake_runs`: per-run folder namespace + skips + analysis/rollback notes.
 *  - `sf_memory_intake_ledger`: latest committed doc per (folder, source relPath) for safe version updates.
 *  - `sf_memory_intake_hashes`: content-hash registry for cross-path / cross-run de-duplication.
 *  - `sf_memory_intake_receipts`: per-run content-hash -> commit receipt (confirm retry idempotency).
 */
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { sha256Hex } from "../../../domain/hashing.ts";
import { containsUnredactedCredential } from "../../../domain/redact.ts";
import type { SuperfishEngine } from "../../../domain/engine.ts";
import type { SqlDatabase } from "../../../storage/sqlite-engine.ts";
import { ensureSelfAndOnboardingSchema } from "../../../storage/onboarding-store.ts";
import { parseJsonValue as parseJson } from "../../../storage/store-helpers.ts";
import type { DshAgentDefaultModelLike, DshLlmRuntimeLike } from "../../llm-runtime-helper.ts";
import type { AnalysisRunner } from "../../analysis-runner.ts";
import { analyzeIngestDirectory, resolveIngestDirectory, type DirectoryHandles } from "../ingest-directory.ts";
import { IngestService, type IngestRunRow, type OwnerAttribution4 } from "../ingest-runner.ts";
import { OnboardingError } from "../scan-service.ts";
import {
  buildMemoryDraft,
  buildVaultMarkdown,
  contentMentionsTarget,
  extOf,
  folderSlugFor,
  kindLabel,
  localClassify,
  mergeTags,
  sanitizeTitle,
  skipCategoryLabel,
  unparseableReason,
  vaultRelPathFor,
  type LocalClassification,
} from "./classify.ts";
import { createDshMemoryIntakeModelPort, MODEL_UNAVAILABLE_MESSAGE } from "./model-port.ts";
import { sanitizePublicErrorMessage } from "./sanitize-error.ts";
import type {
  MemoryIntakeAnalysisView,
  MemoryIntakeCounts,
  MemoryIntakeGraphView,
  MemoryIntakeItem,
  MemoryIntakeKind,
  MemoryIntakeModelPort,
  MemoryIntakeModelResult,
  MemoryIntakeOutcome,
  MemoryIntakePreview,
  MemoryIntakeRollbackSkippedDetail,
  MemoryIntakeRollbackView,
  MemoryIntakeRunStatus,
  MemoryIntakeSkipCategory,
  MemoryIntakeSkippedFile,
  MemoryIntakeSkipSummary,
  MemoryIntakeSummaryStatus,
} from "./types.ts";

type IntakeEngine = Pick<
  SuperfishEngine,
  | "ingestVaultBatch"
  | "getVaultDocDetail"
  | "listVaultDocs"
  | "setVaultDocAiVisible"
  | "trashVaultDoc"
  | "writeMemory"
  | "pullNextAnalysisBatch"
>;

export interface MemoryIntakeServiceOptions {
  readonly controlDb: SqlDatabase;
  readonly memoryDb?: SqlDatabase | null;
  readonly dataDir: string;
  readonly engine: IntakeEngine;
  readonly directoryHandles: DirectoryHandles;
  readonly llm?: DshLlmRuntimeLike | null;
  readonly agentDefaultModel?: DshAgentDefaultModelLike | null;
  readonly modelRoute?: { readonly provider: string; readonly model: string } | null;
  readonly modelPort?: MemoryIntakeModelPort | null;
  readonly analysisRunner?: AnalysisRunner | null;
  readonly now?: () => string;
  readonly autoStart?: boolean;
  readonly pollMs?: number;
  readonly modelTimeoutMs?: number;
  readonly maxTokens?: number;
}

interface IntakeSlice {
  sliceId: string;
  fileName: string;
  state: "pending" | "done";
  attempts: number;
  tokenCost: number;
  relPath: string;
  contentSha256: string;
  sizeBytes: number;
  kind: MemoryIntakeKind;
  title: string;
  tags: string[];
  wikilinkTargets: string[];
  evidenceLinks: string[];
  uncertainRelations: string[];
  summary: string;
  summaryStatus: MemoryIntakeSummaryStatus;
  summaryModel?: string;
  summaryError?: string;
  processed: boolean;
  needsUpdate: boolean;
  aiVisible: boolean;
  error?: string;
  commitState?: "committed" | "rolled_back";
  updated?: boolean;
  docId?: string;
  docVersion?: number;
  memoryEntryId?: string;
  memoryError?: string;
  commitError?: string;
  vaultRelPath?: string;
  vaultStem?: string;
}

interface RunMetaRow {
  run_id: string;
  folder_slug: string;
  folder_label: string;
  allow_ai_analysis: number;
  model_label: string | null;
  model_available: number;
  skipped_json: string;
  errors_json: string;
  analysis_batch_id: string | null;
  analysis_note: string | null;
  rollback_json: string | null;
  created_at: string;
  updated_at: string;
}

interface LedgerRow {
  doc_key: string;
  folder_slug: string;
  source_rel_path: string;
  content_sha256: string;
  vault_rel_path: string;
  doc_id: string | null;
  doc_version: number | null;
  written_sha256: string | null;
  ai_visible: number;
  run_id: string;
}

interface ReceiptRow {
  run_id: string;
  content_sha256: string;
  source_rel_path: string;
  doc_id: string;
  doc_version: number;
  batch_id: string | null;
  written_sha256: string;
  memory_entry_id: string | null;
  outcome: string;
}

interface RawCandidate {
  readonly relPath: string;
  readonly sizeBytes: number;
  readonly contentSha256: string;
  readonly local: LocalClassification;
  readonly needsUpdate: boolean;
}

/** One in-flight single-flight executor per runId (P1-4). */
interface ActiveExecution {
  readonly controller: AbortController;
  aborted: boolean;
  promise: Promise<boolean>;
}

const INTAKE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sf_memory_intake_runs (
  run_id TEXT PRIMARY KEY,
  folder_slug TEXT NOT NULL,
  folder_label TEXT NOT NULL,
  allow_ai_analysis INTEGER NOT NULL DEFAULT 0,
  model_label TEXT,
  model_available INTEGER NOT NULL DEFAULT 0,
  skipped_json TEXT NOT NULL DEFAULT '[]',
  errors_json TEXT NOT NULL DEFAULT '[]',
  analysis_batch_id TEXT,
  analysis_note TEXT,
  rollback_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sf_memory_intake_ledger (
  doc_key TEXT PRIMARY KEY,
  folder_slug TEXT NOT NULL,
  source_rel_path TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  vault_rel_path TEXT NOT NULL,
  doc_id TEXT,
  doc_version INTEGER,
  written_sha256 TEXT,
  ai_visible INTEGER NOT NULL DEFAULT 0,
  run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sf_memory_intake_hashes (
  content_sha256 TEXT PRIMARY KEY,
  doc_key TEXT NOT NULL,
  source_rel_path TEXT NOT NULL,
  folder_slug TEXT NOT NULL,
  doc_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sf_memory_intake_receipts (
  run_id TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  source_rel_path TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  doc_version INTEGER NOT NULL,
  batch_id TEXT,
  written_sha256 TEXT NOT NULL,
  memory_entry_id TEXT,
  outcome TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, content_sha256)
);
`;

function safeMessage(raw: string, fallback = "处理失败"): string {
  return sanitizePublicErrorMessage(raw, fallback);
}

/** Distinguish real trash/file failures from the version/content-changed guard (P2-9). */
function describeTrashFailure(code: string, rawMessage: string): string {
  const safeDetail = sanitizePublicErrorMessage(rawMessage, "");
  const label =
    code === "VAULT_FILE_MISSING" ? "磁盘文件不存在或不可读"
      : code === "VAULT_CONFLICT" ? "文件已被外部修改"
        : code === "VAULT_TRASH_FAILED" ? "移入回收站失败"
          : code === "VAULT_DOC_NOT_FOUND" || code === "VAULT_DOC_NOT_PRESENT" ? "知识库文档已不存在"
            : code === "VAULT_FILE_UNSAFE" ? "目标不是普通文件，已拒绝移入回收站"
              : code === "INVALID_VAULT_PATH" ? "文档路径无效"
                : "文件或回收站操作失败";
  return safeDetail ? `${label}（${code}：${safeDetail}）` : `${label}（${code}）`;
}

/** Supersede targets that were removed/forgotten may be retried without a supersede link. */
function isSupersedeRecoverableFailure(code: string): boolean {
  return code === "SUPERSEDE_TARGET_NOT_FOUND"
    || code === "SUPERSEDE_SCOPE_MISMATCH"
    || code === "MEM_TOMBSTONED";
}

function parseSkipped(raw: string): MemoryIntakeSkippedFile[] {
  const parsed = parseJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((x): x is MemoryIntakeSkippedFile =>
    !!x && typeof x === "object" && typeof (x as MemoryIntakeSkippedFile).relPath === "string"
    && typeof (x as MemoryIntakeSkippedFile).category === "string");
}

export class MemoryIntakeService {
  private readonly controlDb: SqlDatabase;
  private readonly memoryDb: SqlDatabase | null;
  private readonly dataDir: string;
  private readonly engine: IntakeEngine;
  private readonly handles: DirectoryHandles;
  private readonly ingest: IngestService;
  private readonly modelPort: MemoryIntakeModelPort | null;
  private readonly analysisRunner: AnalysisRunner | null;
  private readonly clock: () => string;
  private readonly autoStart: boolean;
  private readonly pollMs: number;
  private readonly maxTokensDefault: number;
  private readonly timers = new Map<string, { cancel: () => void }>();
  private readonly active = new Map<string, ActiveExecution>();
  private readonly committing = new Set<string>();
  private disposed = false;

  constructor(options: MemoryIntakeServiceOptions) {
    this.controlDb = options.controlDb;
    this.memoryDb = options.memoryDb ?? null;
    this.dataDir = options.dataDir;
    this.engine = options.engine;
    this.handles = options.directoryHandles;
    this.analysisRunner = options.analysisRunner ?? null;
    this.clock = options.now ?? (() => new Date().toISOString());
    this.autoStart = options.autoStart !== false;
    this.pollMs = typeof options.pollMs === "number" && options.pollMs > 0 ? options.pollMs : 20;
    this.maxTokensDefault = typeof options.maxTokens === "number" && options.maxTokens > 0 ? Math.floor(options.maxTokens) : 1_000_000;
    this.modelPort = options.modelPort !== undefined
      ? options.modelPort
      : createDshMemoryIntakeModelPort({
          llm: options.llm ?? null,
          agentDefaultModel: options.agentDefaultModel ?? null,
          explicitRoute: options.modelRoute ?? null,
          ...(options.modelTimeoutMs !== undefined ? { timeoutMs: options.modelTimeoutMs } : {}),
        });
    ensureSelfAndOnboardingSchema(this.controlDb);
    this.controlDb.exec(INTAKE_SCHEMA_SQL);
    this.ingest = new IngestService({
      db: this.controlDb,
      dataDir: this.dataDir,
      directoryHandles: this.handles,
      autoStart: false,
      now: this.clock,
    });
    if (this.autoStart) {
      for (const row of this.controlDb.prepare("SELECT run_id FROM sf_ingest_runs WHERE substr(run_id, 1, 3) = 'mi_' AND status = 'running'").all()) {
        const id = String(row.run_id);
        // Never start a second scheduler loop for a run already owned by this instance.
        if (!this.timers.has(id) && !this.active.has(id)) this.schedule(id);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.timers.values()) t.cancel();
    this.timers.clear();
    for (const exec of this.active.values()) this.abortExecution(exec);
    try {
      this.ingest.dispose();
    } catch {
      // already disposed
    }
  }

  private abortExecution(exec: ActiveExecution): void {
    if (exec.aborted) return;
    exec.aborted = true;
    try {
      exec.controller.abort();
    } catch {
      // already aborted
    }
  }

  // ── persistence helpers ──────────────────────────────────────────────────

  private now(): string {
    return this.clock();
  }

  private docKey(folderSlug: string, relPath: string): string {
    return `${folderSlug}\u0000${relPath}`;
  }

  private row(runId: string): IngestRunRow {
    if (typeof runId !== "string" || !/^mi_[A-Za-z0-9-]{1,120}$/.test(runId)) {
      throw new OnboardingError("INGEST_RUN_NOT_FOUND", "找不到这次录入记录。", 404);
    }
    const row = this.controlDb.prepare("SELECT * FROM sf_ingest_runs WHERE run_id = ?").get(runId) as unknown as IngestRunRow | undefined;
    if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "找不到这次录入记录。", 404);
    return row;
  }

  private meta(runId: string): RunMetaRow | null {
    const row = this.controlDb.prepare("SELECT * FROM sf_memory_intake_runs WHERE run_id = ?").get(runId) as unknown as RunMetaRow | undefined;
    return row ?? null;
  }

  private parseSlices(raw: string): IntakeSlice[] {
    const parsed = parseJson<IntakeSlice[]>(raw, []);
    return Array.isArray(parsed) ? parsed : [];
  }

  private writeSlices(runId: string, slices: IntakeSlice[]): void {
    this.controlDb.prepare("UPDATE sf_ingest_runs SET slices_json = ?, updated_at = ? WHERE run_id = ?").run(JSON.stringify(slices), this.now(), runId);
  }

  private touchMeta(runId: string): void {
    this.controlDb.prepare("UPDATE sf_memory_intake_runs SET updated_at = ? WHERE run_id = ?").run(this.now(), runId);
  }

  private addMetaError(runId: string, message: string, relPath?: string): void {
    const meta = this.meta(runId);
    if (!meta) return;
    const safe = safeMessage(message);
    const list = parseJson<Array<{ relPath?: string; message: string }>>(meta.errors_json, []);
    const next = Array.isArray(list) ? [...list] : [];
    if (!next.some((e) => e.message === safe && (relPath === undefined || e.relPath === relPath))) {
      next.push(relPath ? { relPath, message: safe } : { message: safe });
    }
    this.controlDb.prepare("UPDATE sf_memory_intake_runs SET errors_json = ?, updated_at = ? WHERE run_id = ?").run(JSON.stringify(next.slice(-20)), this.now(), runId);
  }

  /** Latest memory entry previously written for the same Vault document (from receipts). */
  private findPreviousMemoryEntryId(docId: string): string | undefined {
    if (!docId) return undefined;
    try {
      const row = this.controlDb.prepare(
        "SELECT memory_entry_id FROM sf_memory_intake_receipts WHERE doc_id = ? AND memory_entry_id IS NOT NULL AND trim(memory_entry_id) <> '' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      ).get(docId) as { memory_entry_id?: unknown } | undefined;
      const id = typeof row?.memory_entry_id === "string" ? row.memory_entry_id.trim() : "";
      return id || undefined;
    } catch {
      return undefined;
    }
  }

  private getLedger(docKey: string): LedgerRow | null {
    const row = this.controlDb.prepare("SELECT * FROM sf_memory_intake_ledger WHERE doc_key = ?").get(docKey) as unknown as LedgerRow | undefined;
    return row ?? null;
  }

  private upsertLedger(input: {
    docKey: string; folderSlug: string; relPath: string; contentSha256: string; vaultRelPath: string;
    docId: string; docVersion: number; writtenSha256: string; aiVisible: number; runId: string;
  }): void {
    const ts = this.now();
    this.controlDb.prepare(
      `INSERT INTO sf_memory_intake_ledger (doc_key, folder_slug, source_rel_path, content_sha256, vault_rel_path, doc_id, doc_version, written_sha256, ai_visible, run_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(doc_key) DO UPDATE SET content_sha256 = excluded.content_sha256, vault_rel_path = excluded.vault_rel_path,
         doc_id = excluded.doc_id, doc_version = excluded.doc_version, written_sha256 = excluded.written_sha256,
         ai_visible = excluded.ai_visible, run_id = excluded.run_id, updated_at = excluded.updated_at`,
    ).run(input.docKey, input.folderSlug, input.relPath, input.contentSha256, input.vaultRelPath, input.docId,
      input.docVersion, input.writtenSha256, input.aiVisible, input.runId, ts, ts);
  }

  private getReceipt(runId: string, contentSha256: string): ReceiptRow | null {
    const row = this.controlDb.prepare("SELECT * FROM sf_memory_intake_receipts WHERE run_id = ? AND content_sha256 = ?").get(runId, contentSha256) as unknown as ReceiptRow | undefined;
    return row ?? null;
  }

  private insertReceipt(input: {
    runId: string; contentSha256: string; relPath: string; docId: string; docVersion: number;
    batchId: string | null; writtenSha256: string; memoryEntryId: string | null; outcome: string;
  }): void {
    this.controlDb.prepare(
      `INSERT INTO sf_memory_intake_receipts (run_id, content_sha256, source_rel_path, doc_id, doc_version, batch_id, written_sha256, memory_entry_id, outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, content_sha256) DO UPDATE SET doc_id = excluded.doc_id, doc_version = excluded.doc_version,
         batch_id = COALESCE(excluded.batch_id, sf_memory_intake_receipts.batch_id), written_sha256 = excluded.written_sha256,
         memory_entry_id = COALESCE(excluded.memory_entry_id, sf_memory_intake_receipts.memory_entry_id), outcome = excluded.outcome`,
    ).run(input.runId, input.contentSha256, input.relPath, input.docId, input.docVersion, input.batchId, input.writtenSha256, input.memoryEntryId, input.outcome, this.now());
  }

  private updateReceiptMemory(runId: string, contentSha256: string, memoryEntryId: string): void {
    this.controlDb.prepare("UPDATE sf_memory_intake_receipts SET memory_entry_id = ? WHERE run_id = ? AND content_sha256 = ?").run(memoryEntryId, runId, contentSha256);
  }

  private findVaultDocByPath(relPath: string): string | null {
    try {
      const listed = this.engine.listVaultDocs({ query: relPath, limit: 2000 });
      if (!listed.ok) return null;
      const hit = listed.data.find((d) => String(d.relPath ?? "").toLowerCase() === relPath.toLowerCase());
      return hit ? hit.docId : null;
    } catch {
      return null;
    }
  }

  // ── local scan (no model, no DB writes) ──────────────────────────────────

  private scanInventory(directoryName: string): {
    readonly rootDir: string;
    readonly folderLabel: string;
    readonly folderSlug: string;
    readonly totalFiles: number;
    readonly candidates: RawCandidate[];
    readonly skipped: MemoryIntakeSkippedFile[];
  } {
    const analysis = analyzeIngestDirectory(this.dataDir, directoryName, this.handles, false);
    const rootDir = analysis.rootDir;
    const folderLabel = basename(rootDir) || "资料夹";
    const folderSlug = folderSlugFor(rootDir, folderLabel);
    const skipped: MemoryIntakeSkippedFile[] = [];
    const candidates: RawCandidate[] = [];
    const seenInScan = new Map<string, string>();

    for (const f of analysis.files) {
      const relPath = f.relName;
      const pushSkip = (category: MemoryIntakeSkipCategory, reason: string, extra?: Partial<MemoryIntakeSkippedFile>) => {
        skipped.push({ relPath, category, reason, sizeBytes: f.size, ...(extra ?? {}) });
      };
      if (f.status === "skipped_blacklist") { pushSkip("blacklist", "隐私或密钥类文件，已跳过，未读取内容"); continue; }
      if (f.status === "skipped_large_media") { pushSkip("large", "超过 512KB 上限，已跳过"); continue; }
      if (f.status === "skipped_unsupported") {
        const reason = f.reason ?? "不支持的文件类型";
        pushSkip(/不可读|空白/.test(reason) ? "unreadable" : "unsupported", reason);
        continue;
      }
      if (f.status === "redacted" || f.redactedCount > 0) { pushSkip("sensitive", "检测到密钥或敏感信息，已跳过，未送入模型、未入库"); continue; }
      const content = f.redactedText ?? "";
      if (!content.trim()) { pushSkip("unreadable", "空白或不可读"); continue; }
      if (containsUnredactedCredential(content)) { pushSkip("sensitive", "检测到密钥或敏感信息，已跳过，未送入模型、未入库"); continue; }
      const bad = unparseableReason(relPath, content);
      if (bad) { pushSkip("unparseable", bad); continue; }
      const hash = sha256Hex(content);
      const duplicateInScan = seenInScan.get(hash);
      if (duplicateInScan) {
        pushSkip("duplicate", `与 ${duplicateInScan} 内容相同，已去重`, { contentSha256: hash, duplicateOf: duplicateInScan });
        continue;
      }
      const docKey = this.docKey(folderSlug, relPath);
      const ledger = this.getLedger(docKey);
      const hashReg = this.controlDb.prepare("SELECT doc_key, source_rel_path FROM sf_memory_intake_hashes WHERE content_sha256 = ?").get(hash) as { doc_key?: unknown; source_rel_path?: unknown } | undefined;
      if (ledger && ledger.content_sha256 === hash) {
        pushSkip("duplicate", "与上次已入库内容相同，未重复导入", { contentSha256: hash, duplicateOf: relPath });
        continue;
      }
      if (hashReg && String(hashReg.doc_key ?? "") !== docKey) {
        const source = String(hashReg.source_rel_path ?? "知识库已有文档");
        pushSkip("duplicate", `知识库已收录相同内容（来自 ${source}），未重复导入`, { contentSha256: hash, duplicateOf: source });
        continue;
      }
      seenInScan.set(hash, relPath);
      const local = localClassify(folderLabel, relPath, content);
      candidates.push({
        relPath, sizeBytes: f.size, contentSha256: hash, local,
        needsUpdate: ledger !== null && ledger.content_sha256 !== hash,
      });
    }
    return { rootDir, folderLabel, folderSlug, totalFiles: analysis.files.length, candidates, skipped };
  }

  private summarizeSkips(skipped: readonly MemoryIntakeSkippedFile[]): MemoryIntakeSkipSummary[] {
    const counts = new Map<MemoryIntakeSkipCategory, number>();
    for (const s of skipped) counts.set(s.category, (counts.get(s.category) ?? 0) + 1);
    return [...counts.entries()].map(([category, count]) => ({ category, count, label: skipCategoryLabel(category) }));
  }

  /** Read-only local inventory preview (no model call, no run row, no grant changes). */
  preview(directoryName: string): MemoryIntakePreview {
    const inv = this.scanInventory(directoryName);
    return {
      folderLabel: inv.folderLabel,
      totalFiles: inv.totalFiles,
      candidates: inv.candidates.length,
      skipped: inv.skipped.filter((s) => s.category !== "duplicate").length,
      duplicate: inv.skipped.filter((s) => s.category === "duplicate").length,
      skipSummary: this.summarizeSkips(inv.skipped),
      duplicates: inv.skipped.filter((s) => s.category === "duplicate").map((s) => ({ relPath: s.relPath, duplicateOf: s.duplicateOf ?? "" })),
    };
  }

  // ── run lifecycle ────────────────────────────────────────────────────────

  /**
   * Real availability probe for the model port (P1-5). Custom/test ports without an
   * `isAvailable` probe keep the legacy "non-null port is usable" behavior; the production
   * DSH adapter probes the default selection + stream + host catalog.
   */
  private async probeModelAvailable(): Promise<boolean> {
    const port = this.modelPort;
    if (!port) return false;
    if (typeof port.isAvailable !== "function") return true;
    try {
      return (await port.isAvailable()) === true;
    } catch {
      return false;
    }
  }

  async startRun(input: { readonly directoryName: string; readonly allowAiAnalysis?: boolean; readonly clientRequestId?: string; readonly maxTokens?: number }): Promise<MemoryIntakeRunStatus> {
    const directoryName = typeof input.directoryName === "string" ? input.directoryName.trim() : "";
    if (!directoryName) throw new OnboardingError("DIRECTORY_NOT_AUTHORIZED", "请先通过系统文件夹选择器选择资料夹。", 403);
    resolveIngestDirectory(this.dataDir, directoryName, this.handles, false);
    // Probe before any read-modify-write: the client-request dedup check and the INSERT below
    // stay in one synchronous turn, so concurrent starts with the same key cannot both insert.
    const modelAvailable = await this.probeModelAvailable();
    const clientRequestId = typeof input.clientRequestId === "string" && input.clientRequestId.trim()
      ? input.clientRequestId.trim().slice(0, 128) : null;
    if (clientRequestId) {
      const existing = this.controlDb.prepare("SELECT run_id, directory_name FROM sf_ingest_runs WHERE client_request_id = ?").get(clientRequestId) as { run_id?: unknown; directory_name?: unknown } | undefined;
      if (existing) {
        if (String(existing.directory_name ?? "") !== directoryName) {
          throw new OnboardingError("DIRECTORY_REQUEST_CONFLICT", "同一个请求编号不能用于不同的资料夹。", 409);
        }
        const runId = String(existing.run_id ?? "");
        if (!runId.startsWith("mi_")) throw new OnboardingError("INGEST_RUN_CONFLICT", "请求编号已被占用，请重试。", 409);
        return this.getStatus(runId);
      }
    }
    const inv = this.scanInventory(directoryName);
    const allowAi = input.allowAiAnalysis === true;
    const runId = `mi_${randomUUID()}`;
    const ts = this.now();
    const candidates = inv.candidates;
    const slices: IntakeSlice[] = candidates.map((c, i) => {
      const vp = vaultRelPathFor(inv.folderSlug, c.relPath);
      return {
        sliceId: `sl_${i + 1}`,
        fileName: c.relPath,
        state: "pending",
        attempts: 0,
        tokenCost: 0,
        relPath: c.relPath,
        contentSha256: c.contentSha256,
        sizeBytes: c.sizeBytes,
        kind: c.local.kind,
        title: c.local.title,
        tags: [...c.local.tags],
        wikilinkTargets: [...c.local.wikilinks],
        evidenceLinks: [],
        uncertainRelations: [],
        summary: "",
        summaryStatus: "local-empty",
        processed: false,
        needsUpdate: c.needsUpdate,
        aiVisible: allowAi,
        vaultRelPath: vp.vaultRelPath,
        vaultStem: vp.vaultStem,
      };
    });
    // Evidence links: only explicit [[wikilinks]] from the original text that map to one unique candidate.
    const keyMap = new Map<string, string[]>();
    const addKey = (key: string, sliceId: string) => {
      const k = key.trim().toLowerCase();
      if (!k) return;
      const arr = keyMap.get(k) ?? [];
      if (!arr.includes(sliceId)) arr.push(sliceId);
      keyMap.set(k, arr);
    };
    for (const s of slices) {
      const file = s.relPath.split("/").pop() ?? s.relPath;
      const ext = extOf(file);
      const stem = ext ? file.slice(0, -ext.length) : file;
      addKey(stem, s.sliceId);
      addKey(s.title, s.sliceId);
      addKey(s.relPath, s.sliceId);
      addKey(file, s.sliceId);
    }
    for (const s of slices) {
      const links: string[] = [];
      for (const target of s.wikilinkTargets) {
        const ids = keyMap.get(target) ?? [];
        if (ids.length !== 1 || ids[0] === s.sliceId) continue;
        const other = slices.find((x) => x.sliceId === ids[0]);
        if (other?.vaultStem && !links.includes(other.vaultStem)) links.push(other.vaultStem);
      }
      s.evidenceLinks = links;
    }
    const skippedCount = inv.skipped.filter((s) => s.category !== "duplicate").length;
    const maxTokens = typeof input.maxTokens === "number" && Number.isFinite(input.maxTokens) && input.maxTokens > 0 ? Math.floor(input.maxTokens) : this.maxTokensDefault;
    const modelLabel = this.modelPort ? this.modelPort.label : null;
    this.controlDb.prepare(
      `INSERT INTO sf_ingest_runs (run_id, client_request_id, directory_name, directory_path, status, created_at, updated_at, total_files, skipped_count, pending_files, slices_json, used_tokens, max_tokens, notes_json, memory_json, privacy_json, import_batch_id, imported_docs_count, imported_memory_count, stage_label, processed_count, progress_percent)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, 0, ?, '[]', '[]', ?, NULL, 0, 0, ?, 0, 0)`,
    ).run(runId, clientRequestId, directoryName, inv.rootDir, ts, ts, inv.totalFiles, skippedCount, slices.length,
      JSON.stringify(slices), maxTokens, JSON.stringify({
        redactedCount: 0, secretFilesRedacted: 0, filteredSubagentCount: 0, injectionAttemptBlocked: false,
        blacklistSkippedCount: inv.skipped.filter((s) => s.category === "blacklist").length,
      }), "本地盘点完成，准备分类");
    this.controlDb.prepare(
      `INSERT INTO sf_memory_intake_runs (run_id, folder_slug, folder_label, allow_ai_analysis, model_label, model_available, skipped_json, errors_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
    ).run(runId, inv.folderSlug, inv.folderLabel, allowAi ? 1 : 0, modelLabel, modelAvailable ? 1 : 0, JSON.stringify(inv.skipped), ts, ts);
    if (this.autoStart) this.schedule(runId);
    return this.getStatus(runId);
  }

  private schedule(runId: string): void {
    if (this.disposed || this.timers.has(runId)) return;
    let cancelled = false;
    let handle: ReturnType<typeof setTimeout> | null = null;
    const entry = {
      cancel: () => {
        cancelled = true;
        if (handle !== null) { clearTimeout(handle); handle = null; }
      },
    };
    const removeOwnEntry = (): void => {
      // P1-4: an old (cancelled) tick must never delete the timer entry of a newer resumed schedule.
      if (this.timers.get(runId) === entry) this.timers.delete(runId);
    };
    this.timers.set(runId, entry);
    const tick = async (): Promise<void> => {
      if (cancelled || this.disposed) { removeOwnEntry(); return; }
      let progressed = false;
      try {
        progressed = await this.processNextSlice(runId);
      } catch (err) {
        try {
          if (!cancelled && !this.disposed) {
            const msg = err instanceof OnboardingError ? safeMessage(err.message) : "整理中断，请重新开始或稍后重试";
            this.addMetaError(runId, msg);
            this.controlDb.prepare("UPDATE sf_ingest_runs SET status = 'failed', stage_label = ?, updated_at = ? WHERE run_id = ? AND status = 'running'").run(safeMessage(msg).slice(0, 80), this.now(), runId);
          }
        } catch { /* timer must never throw */ }
        removeOwnEntry();
        return;
      }
      if (cancelled || this.disposed) { removeOwnEntry(); return; }
      let status = "";
      try {
        status = String((this.controlDb.prepare("SELECT status FROM sf_ingest_runs WHERE run_id = ?").get(runId) as { status?: unknown } | undefined)?.status ?? "");
      } catch { status = ""; }
      if (status !== "running" || !progressed) { removeOwnEntry(); return; }
      handle = setTimeout(() => { void tick(); }, this.pollMs);
      handle.unref?.();
    };
    handle = setTimeout(() => { void tick(); }, 0);
    handle.unref?.();
  }

  /** Process (or finish stepping) the next pending slice. Exposed for deterministic tests. */
  async processNextSlice(runId: string): Promise<boolean> {
    // P1-4 single-flight: at most one executor body per runId at any moment. Concurrent calls
    // share the in-flight promise; a resumed run waits for a cancelled executor to settle first
    // (so the late/aborted result can never race with, or advance past, the new executor).
    for (;;) {
      const existing = this.active.get(runId);
      if (!existing) break;
      if (existing.aborted) {
        await existing.promise.catch(() => false);
        continue;
      }
      return existing.promise;
    }
    const controller = new AbortController();
    const state: ActiveExecution = { controller, aborted: false, promise: Promise.resolve(false) };
    const task = this.runSliceExecution(runId, state).finally(() => {
      if (this.active.get(runId) === state) this.active.delete(runId);
    });
    state.promise = task;
    this.active.set(runId, state);
    return task;
  }

  private isStopped(state: ActiveExecution): boolean {
    return state.aborted || state.controller.signal.aborted || this.disposed;
  }

  /**
   * Re-read the run's slices from SQLite and merge only the finished slice's fields, so a stale
   * in-memory snapshot can never roll back another slice's done state or progress (P1-4).
   */
  private mergeCompletedSlice(runId: string, sliceId: string, mutate: (slice: IntakeSlice) => void): boolean {
    const freshRow = this.row(runId);
    if (freshRow.status !== "running") return false;
    const freshSlices = this.parseSlices(freshRow.slices_json);
    const target = freshSlices.find((s) => s.sliceId === sliceId);
    if (!target || target.state !== "pending" || target.processed) return false;
    mutate(target);
    target.processed = true;
    this.writeSlices(runId, freshSlices);
    return true;
  }

  private async runSliceExecution(runId: string, state: ActiveExecution): Promise<boolean> {
    const row = this.row(runId);
    if (row.status !== "running") return false;
    if (this.isStopped(state)) return false;
    const slices = this.parseSlices(row.slices_json);
    const idx = slices.findIndex((s) => s.state === "pending");
    if (idx < 0) {
      if (this.isStopped(state)) return false;
      this.ingest.step(runId, 1);
      this.touchMeta(runId);
      return false;
    }
    const slice = slices[idx]!;
    const sliceId = slice.sliceId;
    if (!slice.processed) {
      let rootDir: string;
      try {
        rootDir = resolveIngestDirectory(this.dataDir, row.directory_name, this.handles, false);
      } catch {
        if (this.isStopped(state)) return false;
        const msg = "资料夹授权已失效，进度已保留，重新授权后可继续";
        this.addMetaError(runId, msg);
        this.controlDb.prepare("UPDATE sf_ingest_runs SET status = 'paused', stage_label = ?, updated_at = ? WHERE run_id = ? AND status = 'running'").run(msg, this.now(), runId);
        return false;
      }
      const read = this.readSourceFile(rootDir, slice.relPath);
      if (!read.ok) {
        if (this.isStopped(state)) return false;
        const merged = this.mergeCompletedSlice(runId, sliceId, (target) => {
          target.error = read.reason;
          target.summaryStatus = "failed";
          target.summaryError = read.reason;
        });
        if (!merged) return false;
      } else if (sha256Hex(read.content) !== slice.contentSha256) {
        if (this.isStopped(state)) return false;
        const changedMsg = "文件在盘点后发生了变化，请重新开始整理";
        const merged = this.mergeCompletedSlice(runId, sliceId, (target) => {
          target.error = changedMsg;
          target.summaryStatus = "failed";
          target.summaryError = changedMsg;
        });
        if (!merged) return false;
      } else {
        const meta = this.meta(runId);
        const allowAi = meta ? Number(meta.allow_ai_analysis) === 1 : false;
        if (!allowAi) {
          if (this.isStopped(state)) return false;
          const merged = this.mergeCompletedSlice(runId, sliceId, (target) => {
            target.summary = "";
            target.summaryStatus = "local-empty";
            target.tokenCost = 0;
          });
          if (!merged) return false;
        } else if (!this.modelPort) {
          if (this.isStopped(state)) return false;
          const merged = this.mergeCompletedSlice(runId, sliceId, (target) => {
            target.summary = "";
            target.summaryStatus = "failed";
            target.summaryError = MODEL_UNAVAILABLE_MESSAGE;
            target.tokenCost = 0;
          });
          if (!merged) return false;
        } else {
          let result: MemoryIntakeModelResult;
          try {
            result = await this.modelPort.classify({ fileName: slice.relPath, content: read.content, signal: state.controller.signal });
          } catch (err) {
            // A cancelled stream (pause / dispose) is not a model failure to persist.
            if (this.isStopped(state)) return false;
            result = { ok: false, error: err instanceof Error ? safeMessage(err.message) : "模型调用失败" };
          }
          // P1-4: discard any result that arrived after pause()/dispose() aborted this execution.
          if (this.isStopped(state)) return false;
          const freshRow = this.row(runId);
          if (freshRow.status !== "running") return false;
          const freshSlices = this.parseSlices(freshRow.slices_json);
          const freshSlice = freshSlices.find((s) => s.sliceId === sliceId);
          if (!freshSlice || freshSlice.state !== "pending" || freshSlice.processed) return false;
          const modelLabel = result.modelLabel || this.modelPort.label;
          if (result.ok && typeof result.summary === "string" && result.summary.trim()) {
            freshSlice.summary = result.summary.trim().slice(0, 400);
            freshSlice.summaryStatus = "ai";
            freshSlice.summaryModel = modelLabel;
            freshSlice.summaryError = undefined;
            if (result.title && result.title.trim()) freshSlice.title = sanitizeTitle(result.title, freshSlice.title);
            if (result.kind) freshSlice.kind = result.kind;
            freshSlice.tags = mergeTags(freshSlice.tags, result.tags ?? []);
            this.applyModelRelations(freshSlices, freshSlice, result.relations ?? [], read.content);
            if (meta) {
              this.controlDb.prepare("UPDATE sf_memory_intake_runs SET model_label = ?, model_available = 1, updated_at = ? WHERE run_id = ?").run(modelLabel, this.now(), runId);
            }
          } else {
            freshSlice.summary = "";
            freshSlice.summaryStatus = "failed";
            freshSlice.summaryError = safeMessage(result.error || "模型调用失败", "模型调用失败");
            if (freshSlice.summaryError === MODEL_UNAVAILABLE_MESSAGE) {
              try {
                this.controlDb.prepare("UPDATE sf_memory_intake_runs SET model_available = 0, updated_at = ? WHERE run_id = ?").run(this.now(), runId);
              } catch { /* status label only */ }
            }
          }
          const usage = Number(result.usageTokens);
          freshSlice.tokenCost = Number.isFinite(usage) && usage > 0 ? Math.floor(usage) : Math.max(1, Math.round((read.content.length + 500) / 4));
          freshSlice.processed = true;
          this.writeSlices(runId, freshSlices);
        }
      }
    }
    if (this.isStopped(state)) return false;
    const fresh = this.row(runId);
    if (fresh.status !== "running") return false;
    // Persisted result + cursor advancement happen in one synchronous turn (no await between),
    // and `stepIngestRun` only claims slices still in `state:"pending"` / not yet counted.
    const out = this.ingest.step(runId, 1);
    this.touchMeta(runId);
    return out.claimed > 0 || out.status !== "running";
  }

  private applyModelRelations(slices: IntakeSlice[], slice: IntakeSlice, relations: readonly string[], content: string): void {
    for (const raw of relations) {
      const rel = typeof raw === "string" ? raw.trim() : "";
      if (!rel) continue;
      const norm = rel.toLowerCase().replace(/^\[\[|\]\]$/g, "").replace(/\.md$/, "").trim();
      if (!norm) continue;
      let matched: IntakeSlice | null = null;
      let matchCount = 0;
      for (const other of slices) {
        if (other.sliceId === slice.sliceId) continue;
        const file = other.relPath.split("/").pop() ?? "";
        const ext = extOf(file);
        const stem = (ext ? file.slice(0, -ext.length) : file).toLowerCase();
        const keys = [other.relPath.toLowerCase(), file.toLowerCase(), stem, other.title.toLowerCase()];
        if (keys.some((k) => k === norm || k === `${norm}.md` || norm.endsWith(`/${k}`))) {
          matched = other;
          matchCount += 1;
        }
      }
      if (matchCount === 1 && matched) {
        const file = matched.relPath.split("/").pop() ?? "";
        const ext = extOf(file);
        const stem = ext ? file.slice(0, -ext.length) : file;
        const evidence = contentMentionsTarget(content, [stem, matched.title, file, matched.relPath]);
        if (evidence && matched.vaultStem) {
          if (!slice.evidenceLinks.includes(matched.vaultStem)) slice.evidenceLinks.push(matched.vaultStem);
        } else {
          const label = `与「${matched.title}」可能相关（AI 推断，未写入图谱）`;
          if (!slice.uncertainRelations.includes(label)) slice.uncertainRelations.push(label);
        }
      } else {
        const label = `${rel.slice(0, 80)}（未找到对应文档，未写入图谱）`;
        if (!slice.uncertainRelations.includes(label)) slice.uncertainRelations.push(label);
      }
    }
  }

  private readSourceFile(rootDir: string, relPath: string): { ok: true; content: string } | { ok: false; reason: string } {
    try {
      const abs = resolve(rootDir, relPath);
      const rel = relative(rootDir, abs);
      if (!rel || rel.startsWith("..") || resolve(rootDir, rel) !== abs) return { ok: false, reason: "路径越界，已拒绝读取" };
      const real = realpathSync(abs);
      const realRel = relative(rootDir, real);
      if (!realRel || realRel.startsWith("..") || resolve(rootDir, realRel) !== real) return { ok: false, reason: "路径越界，已拒绝读取" };
      const st = statSync(real);
      if (!st.isFile() || st.nlink !== 1) return { ok: false, reason: "文件不可读或为链接，已跳过" };
      if (st.size > 512 * 1024) return { ok: false, reason: "超过 512KB 上限，已跳过" };
      const content = readFileSync(real, "utf8");
      if (!content.trim() || /[\0\uFFFD]/u.test(content)) return { ok: false, reason: "空白或不可读" };
      if (containsUnredactedCredential(content)) return { ok: false, reason: "检测到密钥或敏感信息，已跳过" };
      return { ok: true, content };
    } catch {
      return { ok: false, reason: "文件不可读，已跳过" };
    }
  }

  pause(runId: string): MemoryIntakeRunStatus {
    const row = this.row(runId);
    const timer = this.timers.get(runId);
    if (timer) { timer.cancel(); this.timers.delete(runId); }
    // Abort the real in-flight model stream so pausing stops token consumption and the late
    // result is discarded instead of being persisted or advancing the cursor.
    const active = this.active.get(runId);
    if (active) this.abortExecution(active);
    if (row.status === "running") {
      this.ingest.pause(runId);
      this.touchMeta(runId);
    }
    return this.getStatus(runId);
  }

  resume(runId: string): MemoryIntakeRunStatus {
    const row = this.row(runId);
    if (row.status === "paused") {
      // The baseline public resume rejects mi_ ids to prevent cross-route drivers. Memory intake
      // owns this state transition and its own scheduler, so resume it here without re-entering
      // the baseline public API. step/pause remain shared synchronous cursor operations.
      this.controlDb.prepare("UPDATE sf_ingest_runs SET status = 'running', stage_label = ?, updated_at = ? WHERE run_id = ?").run("继续处理中", this.now(), runId);
      this.touchMeta(runId);
      if (this.autoStart) this.schedule(runId);
    } else if (row.status === "budget_stopped") {
      const nextMax = Number(row.max_tokens) + 1_000_000;
      this.controlDb.prepare("UPDATE sf_ingest_runs SET status = 'running', max_tokens = ?, stage_label = ?, updated_at = ? WHERE run_id = ?").run(nextMax, "继续处理中", this.now(), runId);
      this.touchMeta(runId);
      if (this.autoStart) this.schedule(runId);
    } else if (row.status === "running" && this.autoStart) {
      this.schedule(runId);
    }
    return this.getStatus(runId);
  }

  // ── status ───────────────────────────────────────────────────────────────

  private itemOutcome(s: IntakeSlice): MemoryIntakeOutcome {
    if (s.commitState === "committed") return s.updated ? "updated" : "committed";
    if (s.commitState === "rolled_back") return "skipped";
    if (s.error || s.commitError) return "failed";
    if (s.processed) return "ready";
    return "pending";
  }

  private buildGraph(slices: readonly IntakeSlice[]): MemoryIntakeGraphView {
    const docSlices = slices.filter((s) => s.commitState === "committed" && typeof s.docId === "string" && s.docId);
    const titleByDoc = new Map<string, string>();
    const tags = new Set<string>();
    const docLinks: Array<{ fromDocId: string; fromTitle: string; toDocId: string; toTitle: string }> = [];
    const provenance: Array<{ relPath: string; title: string; docId: string; contentSha256: string; aiVisible: boolean; tags: readonly string[]; linkedTitles: readonly string[] }> = [];
    let analyzedDocCount = 0;
    for (const s of docSlices) {
      const res = this.engine.getVaultDocDetail(s.docId!);
      if (res.ok) titleByDoc.set(res.data.docId, res.data.title || s.title);
    }
    for (const s of docSlices) {
      const res = this.engine.getVaultDocDetail(s.docId!);
      if (!res.ok) continue;
      const d = res.data;
      const docTags = d.tags ?? [];
      for (const t of docTags) tags.add(t);
      if ((d.category && d.category.trim()) || (d.analysisSummary && d.analysisSummary.trim())) analyzedDocCount += 1;
      const linkedTitles: string[] = [];
      for (const l of d.outgoingLinks ?? []) {
        if (l.resolution !== "resolved" || !l.resolvedDocId) continue;
        const toTitle = titleByDoc.get(l.resolvedDocId) ?? l.targetRaw;
        linkedTitles.push(toTitle);
        if (!docLinks.some((x) => x.fromDocId === d.docId && x.toDocId === l.resolvedDocId)) {
          docLinks.push({ fromDocId: d.docId, fromTitle: d.title || s.title, toDocId: l.resolvedDocId, toTitle });
        }
      }
      provenance.push({
        relPath: s.relPath, title: d.title || s.title, docId: d.docId, contentSha256: s.contentSha256,
        aiVisible: d.aiVisible, tags: docTags, linkedTitles,
      });
    }
    let memoryLinkCount = 0;
    const memIds = docSlices.map((s) => s.memoryEntryId).filter((x): x is string => typeof x === "string" && x.length > 0);
    if (this.memoryDb && memIds.length > 0) {
      try {
        const ph = memIds.map(() => "?").join(", ");
        const row = this.memoryDb.prepare(`SELECT count(*) AS n FROM mem_links WHERE from_entry_id IN (${ph}) OR to_entry_id IN (${ph})`).get(...memIds, ...memIds) as { n?: unknown } | undefined;
        memoryLinkCount = Number(row?.n ?? 0);
      } catch { /* older memory DB without mem_links */ }
    }
    const uncertain: Array<{ relPath: string; target: string }> = [];
    for (const s of slices) for (const target of s.uncertainRelations ?? []) uncertain.push({ relPath: s.relPath, target });
    return {
      tagCount: tags.size,
      tags: [...tags].sort((a, b) => a.localeCompare(b)),
      docLinkCount: docLinks.length,
      docLinks,
      memoryLinkCount,
      provenance,
      uncertainRelations: uncertain,
      analyzedDocCount,
    };
  }

  private analysisView(meta: RunMetaRow | null): MemoryIntakeAnalysisView {
    if (!meta) return { batchId: null, status: null, processedCount: null, note: null };
    const batchId = meta.analysis_batch_id ?? null;
    if (!batchId) return { batchId: null, status: null, processedCount: null, note: meta.analysis_note ?? null };
    try {
      const b = this.controlDb.prepare("SELECT status, summary_json FROM sf_analysis_batches WHERE batch_id = ?").get(batchId) as { status?: unknown; summary_json?: unknown } | undefined;
      if (!b) return { batchId, status: null, processedCount: null, note: meta.analysis_note ?? null };
      const summary = parseJson<Record<string, unknown>>(String(b.summary_json ?? "{}"), {});
      const pc = Number(summary.processedCount);
      return {
        batchId,
        status: String(b.status ?? ""),
        processedCount: Number.isFinite(pc) && pc >= 0 ? Math.floor(pc) : null,
        note: meta.analysis_note ?? null,
      };
    } catch {
      return { batchId, status: null, processedCount: null, note: meta.analysis_note ?? null };
    }
  }

  private rollbackView(meta: RunMetaRow | null, status: string, committedCount: number): MemoryIntakeRollbackView {
    let record: { rolledBackDocs?: unknown; skippedDocs?: unknown; retainedMemoryEntryIds?: unknown; message?: unknown; skipped?: unknown } | null = null;
    if (meta?.rollback_json) {
      const parsed = parseJson<Record<string, unknown> | null>(meta.rollback_json, null);
      if (parsed && typeof parsed === "object") record = parsed;
    }
    const rolledBackDocs = record ? Number(record.rolledBackDocs ?? 0) : 0;
    const skippedDocs = record ? Number(record.skippedDocs ?? 0) : 0;
    const retained = Array.isArray(record?.retainedMemoryEntryIds)
      ? (record!.retainedMemoryEntryIds as unknown[]).filter((x): x is string => typeof x === "string") : [];
    const message = record && typeof record.message === "string" ? sanitizePublicErrorMessage(record.message, "撤回结果待确认") : null;
    const skippedDetails: MemoryIntakeRollbackSkippedDetail[] = [];
    if (Array.isArray(record?.skipped)) {
      for (const item of record!.skipped as unknown[]) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const relPath = typeof rec.relPath === "string" ? rec.relPath : "";
        const reason = typeof rec.reason === "string" ? sanitizePublicErrorMessage(rec.reason) : "";
        if (!relPath && !reason) continue;
        skippedDetails.push({
          relPath,
          category: rec.category === "trash_failed" ? "trash_failed" : "changed",
          ...(typeof rec.code === "string" && rec.code ? { code: rec.code } : {}),
          reason,
        });
      }
    }
    return {
      // Still retryable while any committed document has not been moved to trash (including a
      // partially rolled-back run that still has skipped/remaining committed docs).
      available: committedCount > 0 && (status === "completed" || status === "ready_for_confirm" || status === "rolled_back"),
      rolledBackDocs,
      skippedDocs,
      retainedMemoryEntryIds: retained,
      message,
      skipped: skippedDetails,
    };
  }

  getStatus(runId: string): MemoryIntakeRunStatus {
    const row = this.row(runId);
    const meta = this.meta(runId);
    if (!meta) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "找不到这次录入记录。", 404);
    const slices = this.parseSlices(row.slices_json);
    const skipped = parseSkipped(meta.skipped_json);
    let processed = 0;
    let added = 0;
    let updated = 0;
    let ready = 0;
    let failed = 0;
    let memoriesCreated = 0;
    let summaryFailed = 0;
    const items: MemoryIntakeItem[] = slices.map((s) => {
      if (s.state === "done") processed += 1;
      if (s.summaryStatus === "failed") summaryFailed += 1;
      const outcome = this.itemOutcome(s);
      if (outcome === "committed") added += 1;
      else if (outcome === "updated") updated += 1;
      else if (outcome === "failed") failed += 1;
      else if (outcome === "ready") ready += 1;
      if (s.memoryEntryId) memoriesCreated += 1;
      const summaryError = s.summaryError ? sanitizePublicErrorMessage(s.summaryError) : undefined;
      const memoryError = s.memoryError ? sanitizePublicErrorMessage(s.memoryError) : undefined;
      const itemError = s.error ? sanitizePublicErrorMessage(s.error) : undefined;
      const commitError = s.commitError ? sanitizePublicErrorMessage(s.commitError) : undefined;
      return {
        id: s.sliceId,
        relPath: s.relPath,
        title: s.title,
        kind: s.kind,
        contentSha256: s.contentSha256,
        sizeBytes: s.sizeBytes,
        state: s.state,
        processed: s.processed === true,
        outcome,
        updated: s.updated === true,
        needsUpdate: s.needsUpdate === true,
        aiVisible: s.aiVisible === true,
        summary: s.summary,
        summaryStatus: s.summaryStatus,
        ...(s.summaryModel ? { summaryModel: s.summaryModel } : {}),
        ...(summaryError ? { summaryError } : {}),
        tags: s.tags ?? [],
        evidenceLinks: s.evidenceLinks ?? [],
        uncertainRelations: s.uncertainRelations ?? [],
        ...(s.docId ? { docId: s.docId } : {}),
        ...(s.docVersion !== undefined ? { docVersion: s.docVersion } : {}),
        ...(s.memoryEntryId ? { memoryEntryId: s.memoryEntryId } : {}),
        ...(memoryError ? { memoryError } : {}),
        ...(itemError ? { error: itemError } : {}),
        ...(commitError ? { commitError } : {}),
      };
    });
    const duplicate = skipped.filter((s) => s.category === "duplicate").length;
    const skippedNonDup = skipped.filter((s) => s.category !== "duplicate").length;
    const counts: MemoryIntakeCounts = {
      totalFiles: Number(row.total_files ?? 0),
      candidates: slices.length,
      ready,
      added,
      updated,
      duplicate,
      skipped: skippedNonDup,
      failed,
      summaryFailed,
      memoriesCreated,
    };
    let directoryValid = true;
    try {
      resolveIngestDirectory(this.dataDir, row.directory_name, this.handles, false);
    } catch {
      directoryValid = false;
    }
    const status = String(row.status) as MemoryIntakeRunStatus["status"];
    const processedCount = Number(row.processed_count ?? 0);
    const percent = Math.max(0, Math.min(100, Number(row.progress_percent ?? 0)));
    let stageLabel = "本地盘点完成，准备分类";
    if (status === "paused") stageLabel = "已暂停，继续会从断点接着整理";
    else if (status === "running") stageLabel = processedCount <= 0 ? "本地盘点完成，准备分类" : `正在分类与生成摘要（${processedCount}/${slices.length}）`;
    else if (status === "ready_for_confirm") stageLabel = (added + updated) > 0 ? `部分完成：已写入 ${added + updated} 篇，${failed + ready + slices.filter((s) => !s.processed).length} 项未完成，可重试` : "整理完成，等待确认写入知识库";
    else if (status === "completed") stageLabel = (added + updated) > 0 ? `已完成：${added + updated} 篇资料已写入知识库，${memoriesCreated} 条记忆已生成` : "没有需要写入的新内容";
    else if (status === "rolled_back") {
      // Prefer the persisted detailed rollback stage label (e.g. partial rollback reasons).
      const stored = typeof row.stage_label === "string" ? row.stage_label.trim() : "";
      stageLabel = stored || "已撤回本次写入";
    }
    else if (status === "budget_stopped") stageLabel = "已到模型额度上限，已停止整理";
    else if (status === "failed") {
      const errs = parseJson<Array<{ message?: unknown }>>(meta.errors_json, []);
      stageLabel = Array.isArray(errs) && errs.length > 0 ? String(errs[errs.length - 1]?.message ?? "整理中断，请重新开始") : "整理中断，请重新开始";
    }
    if (!directoryValid && (status === "running" || status === "paused" || status === "ready_for_confirm")) {
      stageLabel = `${stageLabel}（资料夹授权已失效，请重新选择资料夹）`;
    }
    const graph = this.buildGraph(slices);
    const rollback = this.rollbackView(meta, status, added + updated);
    const parsedErrors = parseJson<Array<{ relPath?: string; message?: unknown }>>(meta.errors_json, []);
    const errors: Array<{ relPath?: string; message: string }> = Array.isArray(parsedErrors)
      ? parsedErrors
          .filter((e) => e && typeof e === "object")
          .map((e) => ({
            ...(typeof e.relPath === "string" && e.relPath ? { relPath: e.relPath } : {}),
            message: sanitizePublicErrorMessage(e.message),
          }))
      : [];
    const finalStageLabel = sanitizePublicErrorMessage(stageLabel, "整理状态待确认");
    const resultOk = status === "completed";
    return {
      runId, status, directoryName: row.directory_name, folderLabel: meta.folder_label,
      allowAiAnalysis: Number(meta.allow_ai_analysis) === 1,
      modelLabel: meta.model_label ?? null,
      modelAvailable: Number(meta.model_available) === 1,
      directoryValid,
      createdAt: meta.created_at, updatedAt: meta.updated_at || row.updated_at,
      stageLabel: finalStageLabel,
      progress: { total: slices.length, processed: processedCount, percent },
      counts, items, skipped, skipSummary: this.summarizeSkips(skipped),
      graph, analysis: this.analysisView(meta), rollback, resultOk,
      errors,
    };
  }

  /** Most relevant run to restore when the dialog is reopened (active run first, else latest). */
  latestRun(): MemoryIntakeRunStatus | null {
    const row = this.controlDb.prepare(
      `SELECT run_id FROM sf_ingest_runs WHERE substr(run_id, 1, 3) = 'mi_'
       ORDER BY CASE WHEN status IN ('running','paused','ready_for_confirm','budget_stopped') THEN 0 ELSE 1 END, updated_at DESC, created_at DESC LIMIT 1`,
    ).get() as { run_id?: unknown } | undefined;
    if (!row?.run_id) return null;
    try {
      return this.getStatus(String(row.run_id));
    } catch {
      return null;
    }
  }

  // ── confirm (commit to Vault + memory + graph) ──────────────────────────

  async confirm(runId: string, actor: OwnerAttribution4): Promise<MemoryIntakeRunStatus> {
    const row = this.row(runId);
    if (row.status === "completed") return this.getStatus(runId);
    if (row.status === "rolled_back") throw new OnboardingError("INGEST_RUN_CONFLICT", "这次录入已撤回，请重新开始整理。", 409);
    if (row.status === "running" || row.status === "paused") throw new OnboardingError("INGEST_RUN_NOT_READY", "还没整理完，请稍后再确认。", 409);
    if (row.status === "failed") throw new OnboardingError("INGEST_RUN_NOT_READY", "这次整理已中断，请重新开始。", 409);
    if (row.status !== "ready_for_confirm" && row.status !== "budget_stopped") throw new OnboardingError("INGEST_RUN_NOT_READY", "暂时不能确认写入。", 409);
    if (this.committing.has(runId)) throw new OnboardingError("COMMIT_IN_PROGRESS", "正在写入知识库，请稍候。", 409);
    const meta = this.meta(runId);
    if (!meta) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "找不到这次录入记录。", 404);
    this.committing.add(runId);
    try {
      let rootDir: string;
      try {
        rootDir = resolveIngestDirectory(this.dataDir, row.directory_name, this.handles, false);
      } catch {
        throw new OnboardingError("DIRECTORY_NOT_AUTHORIZED", "授权已失效，请重新选择资料夹并开始新的整理；已写入的内容不会丢失。", 403);
      }
      const slices = this.parseSlices(row.slices_json);
      const folderSlug = meta.folder_slug;
      const folderLabel = meta.folder_label;
      const allowAi = Number(meta.allow_ai_analysis) === 1;
      const actorId = "worker:onboarding-memory-intake";
      const attr = {
        onBehalfOf: "human:owner",
        recordedBy: actor.recordedBy || "panel:http",
        delegationRef: actor.delegationRef || "owner_panel:memory_intake_confirm",
      };
      let lastBatchId: string | null = null;

      for (const slice of slices) {
        if (slice.commitState === "committed" || slice.error || !slice.processed) continue;
        try {
          const read = this.readSourceFile(rootDir, slice.relPath);
          if (!read.ok) { slice.commitError = read.reason; this.writeSlices(runId, slices); continue; }
          if (sha256Hex(read.content) !== slice.contentSha256) {
            slice.commitError = "文件在整理后已变化，请重新开始整理";
            this.writeSlices(runId, slices);
            continue;
          }
          const vp = vaultRelPathFor(folderSlug, slice.relPath);
          const markdown = buildVaultMarkdown({
            title: slice.title, tags: slice.tags, relPath: slice.relPath, contentSha256: slice.contentSha256,
            folderSlug, kind: slice.kind, summary: slice.summary, summaryStatus: slice.summaryStatus,
            ...(slice.summaryModel ? { summaryModel: slice.summaryModel } : {}),
            ...(slice.summaryError ? { summaryError: slice.summaryError } : {}),
            linkedStems: slice.evidenceLinks ?? [], sourceText: read.content,
          });
          const writtenSha = sha256Hex(markdown);
          const docKey = this.docKey(folderSlug, slice.relPath);
          let docId = "";
          let docVersion = 0;
          let outcome: "committed" | "updated" = "committed";
          const receipt = this.getReceipt(runId, slice.contentSha256);
          if (receipt && receipt.written_sha256 === writtenSha) {
            const detail = this.engine.getVaultDocDetail(receipt.doc_id);
            if (!detail.ok) {
              slice.commitError = "知识库里的这篇文档已被修改或删除，未覆盖；请先在知识库核对。";
              this.writeSlices(runId, slices);
              continue;
            }
            if (!detail.data.diskChanged && detail.data.currentVersion === receipt.doc_version && detail.data.contentSha256 === receipt.written_sha256) {
              docId = receipt.doc_id;
              docVersion = receipt.doc_version;
              outcome = receipt.outcome === "updated" ? "updated" : "committed";
              if (receipt.batch_id) lastBatchId = receipt.batch_id;
            } else {
              slice.commitError = "知识库里的这篇文档已被修改或删除，未覆盖；请先在知识库核对。";
              this.writeSlices(runId, slices);
              continue;
            }
          } else {
            const ledger = this.getLedger(docKey);
            let isUpdate = false;
            if (ledger && ledger.doc_id) {
              const detail = this.engine.getVaultDocDetail(ledger.doc_id);
              if (!detail.ok) {
                slice.commitError = "上次写入的文档已不在知识库，未覆盖；请先在知识库核对。";
                this.writeSlices(runId, slices);
                continue;
              }
              if (detail.data.diskChanged || detail.data.currentVersion !== ledger.doc_version || detail.data.contentSha256 !== ledger.written_sha256 || detail.data.relPath !== ledger.vault_rel_path) {
                slice.commitError = "知识库里的这篇文档已被修改，未覆盖；请先在知识库核对。";
                this.writeSlices(runId, slices);
                continue;
              }
              isUpdate = true;
            } else {
              const existing = this.findVaultDocByPath(vp.vaultRelPath);
              if (existing) {
                slice.commitError = "知识库已有同名路径的文档，未覆盖；请先在知识库核对。";
                this.writeSlices(runId, slices);
                continue;
              }
            }
            const res = this.engine.ingestVaultBatch({
              sourceKind: "markdown",
              sourceLabel: `录入记忆 · ${folderLabel}`,
              files: [{ relPath: vp.vaultRelPath, content: markdown, aiVisible: allowAi }],
              actorKind: "worker",
              actorId,
              attribution: attr,
            });
            if (!res.ok) {
              slice.commitError = `写入知识库失败：${safeMessage(res.message)}`;
              this.writeSlices(runId, slices);
              continue;
            }
            const affected = res.data.affectedDocs?.[0];
            docId = affected?.docId ?? res.data.docIds?.[0] ?? "";
            docVersion = affected?.version ?? 0;
            if (!docId) {
              slice.commitError = "写入回执没有返回文档编号，请重试";
              this.writeSlices(runId, slices);
              continue;
            }
            outcome = isUpdate ? "updated" : "committed";
            lastBatchId = res.data.batchId;
            if (allowAi) {
              try {
                const d = this.engine.getVaultDocDetail(docId);
                if (d.ok && d.data.aiVisible !== true) {
                  this.engine.setVaultDocAiVisible(docId, true, actorId, { actorKind: "worker", attribution: attr });
                }
              } catch { /* aiVisible stays as recorded and is reported from the real doc detail */ }
            }
            this.upsertLedger({
              docKey, folderSlug, relPath: slice.relPath, contentSha256: slice.contentSha256, vaultRelPath: vp.vaultRelPath,
              docId, docVersion, writtenSha256: writtenSha, aiVisible: allowAi ? 1 : 0, runId,
            });
            this.controlDb.prepare(
              "INSERT OR IGNORE INTO sf_memory_intake_hashes (content_sha256, doc_key, source_rel_path, folder_slug, doc_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            ).run(slice.contentSha256, docKey, slice.relPath, folderSlug, docId, this.now());
            this.insertReceipt({
              runId, contentSha256: slice.contentSha256, relPath: slice.relPath, docId, docVersion,
              batchId: res.data.batchId, writtenSha256: writtenSha, memoryEntryId: null, outcome,
            });
          }
          slice.docId = docId;
          slice.docVersion = docVersion;
          slice.updated = outcome === "updated";
          slice.commitState = "committed";
          slice.commitError = undefined;
          slice.vaultRelPath = vp.vaultRelPath;
          slice.vaultStem = vp.vaultStem;

          if (slice.summaryStatus === "ai" && slice.summary.trim()) {
            let memoryId = slice.memoryEntryId ?? receipt?.memory_entry_id ?? undefined;
            if (!memoryId) {
              const draft = buildMemoryDraft({
                title: slice.title, summary: slice.summary, relPath: slice.relPath, contentSha256: slice.contentSha256,
                docId, kind: slice.kind, tags: slice.tags, modelLabel: slice.summaryModel || this.modelPort?.label || "DSH 默认模型",
              });
              // P2-11: when the same Vault document is updated, supersede its previously written
              // summary memory (looked up from existing receipts — no schema change needed).
              const previousMemoryId = outcome === "updated" ? this.findPreviousMemoryEntryId(docId) : undefined;
              const supersedes = previousMemoryId && previousMemoryId !== memoryId ? previousMemoryId : undefined;
              // `scopeKind:"project", scopeId:"default"` is an explicit project scope accepted by
              // `resolveMemoryScope` (non-human writers cannot write the shared role scope, so the
              // explicit project scope is the intentional, supported home for intake summaries).
              const memoryBase = {
                scopeKind: "project" as const, scopeId: "default", kind: draft.kind, title: draft.title, body: draft.body, tags: draft.tags,
                sourceRefs: [{ kind: "vault_doc", id: docId }, { kind: "ingest", sourceRef: slice.relPath, contentSha256: slice.contentSha256 }],
                aiVisible: allowAi, createdByKind: "worker" as const, createdById: actorId, origin: "import" as const,
                attribution: { onBehalfOf: "human:owner", recordedBy: attr.recordedBy, delegationRef: attr.delegationRef },
              };
              let memRes = this.engine.writeMemory(supersedes ? { ...memoryBase, supersedesEntryId: supersedes } : memoryBase);
              if (!memRes.ok && supersedes && isSupersedeRecoverableFailure(memRes.code)) {
                // The previous summary was removed/forgotten meanwhile: still record the new one.
                memRes = this.engine.writeMemory(memoryBase);
              }
              if (memRes.ok) {
                memoryId = memRes.data.entry.entryId;
                slice.memoryEntryId = memoryId;
                slice.memoryError = undefined;
                this.updateReceiptMemory(runId, slice.contentSha256, memoryId);
              } else {
                slice.memoryError = safeMessage(memRes.message);
              }
            } else {
              slice.memoryEntryId = memoryId;
            }
          }
        } catch (err) {
          slice.commitError = `写入失败：${err instanceof Error ? safeMessage(err.message) : "未知错误"}`;
        }
        this.writeSlices(runId, slices);
      }

      const failedCount = slices.filter((s) => s.commitState !== "committed" && (s.error || s.commitError)).length;
      const readyLeft = slices.filter((s) => s.commitState !== "committed" && s.processed && !s.error && !s.commitError).length;
      const pendingLeft = slices.filter((s) => s.commitState !== "committed" && !s.processed).length;
      const committedCount = slices.filter((s) => s.commitState === "committed").length;
      const memCount = slices.filter((s) => s.memoryEntryId).length;
      let nextStatus: string;
      let label: string;
      if (readyLeft === 0 && failedCount === 0 && pendingLeft === 0) {
        nextStatus = "completed";
        label = committedCount > 0 ? `已完成：${committedCount} 篇资料已写入知识库，${memCount} 条记忆已生成` : "没有需要写入的新内容";
      } else {
        nextStatus = "ready_for_confirm";
        label = `部分完成：已写入 ${committedCount} 篇，${failedCount + readyLeft + pendingLeft} 项未完成，可重试`;
      }
      const batchId = lastBatchId ?? (this.controlDb.prepare("SELECT batch_id FROM sf_memory_intake_receipts WHERE run_id = ? AND batch_id IS NOT NULL ORDER BY created_at DESC LIMIT 1").get(runId) as { batch_id?: unknown } | undefined)?.batch_id ?? row.import_batch_id ?? null;
      this.controlDb.prepare(
        "UPDATE sf_ingest_runs SET status = ?, imported_docs_count = ?, imported_memory_count = ?, import_batch_id = ?, stage_label = ?, progress_percent = 100, updated_at = ? WHERE run_id = ?",
      ).run(nextStatus, committedCount, memCount, String(batchId ?? ""), label, this.now(), runId);
      this.touchMeta(runId);
      if (allowAi && committedCount > 0) this.maybeStartVaultAnalysis(runId, meta);
      return this.getStatus(runId);
    } finally {
      this.committing.delete(runId);
    }
  }

  private maybeStartVaultAnalysis(runId: string, meta: RunMetaRow): void {
    if (meta.analysis_batch_id) return;
    const runner = this.analysisRunner;
    const note = (text: string, batchId: string | null = null) => {
      try {
        this.controlDb.prepare("UPDATE sf_memory_intake_runs SET analysis_batch_id = COALESCE(?, analysis_batch_id), analysis_note = ?, updated_at = ? WHERE run_id = ?").run(batchId, text, this.now(), runId);
      } catch { /* note only */ }
    };
    if (!runner || typeof runner.startBatch !== "function") {
      note("知识库分析组件未启用；文档已标记为可被 AI 分析，稍后可在知识库分析组中处理。");
      return;
    }
    try {
      const pulled = this.engine.pullNextAnalysisBatch({ groupKind: "vault_analysis", batchSize: 10, source: "backend_runner" });
      if (pulled.ok && pulled.data.items.length > 0) {
        runner.startBatch(pulled.data.batch, pulled.data.items);
        note("已启动知识库分析（后台生成分类与摘要）", pulled.data.batch.batchId);
      } else {
        note(pulled.ok ? "已开启 AI 分析授权，暂无待分析文档" : `知识库分析未能启动：${safeMessage(pulled.message)}`);
      }
    } catch (err) {
      note(`知识库分析未能启动：${err instanceof Error ? safeMessage(err.message) : "未知原因"}`);
    }
  }

  // ── rollback (verified owner only) ───────────────────────────────────────

  rollback(runId: string, input: { readonly actor: OwnerAttribution4; readonly verifiedOwner: boolean; readonly confirmed: boolean }): MemoryIntakeRunStatus {
    if (!input.verifiedOwner) throw new OnboardingError("VERIFIED_OWNER_REQUIRED", "撤回需要当前本人登录确认。", 403);
    if (!input.confirmed) throw new OnboardingError("OWNER_CONFIRMATION_REQUIRED", "请确认撤回本次写入的内容。", 400);
    const row = this.row(runId);
    const initialSlices = this.parseSlices(row.slices_json);
    const hasRemainingCommitted = initialSlices.some((s) => s.commitState === "committed" && typeof s.docId === "string" && s.docId);
    if (row.status === "rolled_back" && !hasRemainingCommitted) return this.getStatus(runId);
    if (row.status !== "completed" && row.status !== "ready_for_confirm" && row.status !== "rolled_back") {
      throw new OnboardingError("INGEST_RUN_NOT_ROLLBACKABLE", "这次录入还没有可撤回的写入。", 409);
    }
    const meta = this.meta(runId);
    if (!meta) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "找不到这次录入记录。", 404);
    const slices = initialSlices;
    const actorId = input.actor.actor || "owner";
    const attr = {
      onBehalfOf: "human:owner",
      recordedBy: input.actor.recordedBy || "panel:http",
      delegationRef: input.actor.delegationRef || "owner_panel:memory_intake_rollback",
    };
    let skippedDocs = 0;
    let changedSkipped = 0;
    const trashFailures: Array<{ readonly relPath: string; readonly code: string; readonly reason: string }> = [];
    const skippedDetails: MemoryIntakeRollbackSkippedDetail[] = [];
    const retainedMemories: string[] = [];
    for (const slice of slices) {
      if (slice.commitState !== "committed" || !slice.docId) continue;
      const receipt = this.getReceipt(runId, slice.contentSha256);
      const detailRes = this.engine.getVaultDocDetail(slice.docId);
      let removable = false;
      if (receipt && receipt.outcome === "committed" && detailRes.ok) {
        const d = detailRes.data;
        removable = d.presence === "present" && !d.diskChanged
          && d.currentVersion === receipt.doc_version && d.contentSha256 === receipt.written_sha256;
      }
      if (!removable) {
        skippedDocs += 1;
        changedSkipped += 1;
        if (slice.memoryEntryId) retainedMemories.push(slice.memoryEntryId);
        const versionReason = receipt && receipt.outcome === "committed"
          ? "文档已被修改或已不在原版本，未撤回"
          : "属于更新版本或已被修改，未撤回";
        skippedDetails.push({ relPath: slice.relPath, category: "changed", reason: versionReason });
        continue;
      }
      const detail = detailRes.ok ? detailRes.data : null;
      const trash = this.engine.trashVaultDoc(
        slice.docId,
        { ...(detail?.contentSha256 ? { baseSha256: detail.contentSha256 } : {}), reason: "撤回录入记忆" },
        actorId,
        { actorKind: "human", attribution: attr },
      );
      if (!trash.ok) {
        skippedDocs += 1;
        if (slice.memoryEntryId) retainedMemories.push(slice.memoryEntryId);
        const code = typeof trash.code === "string" && trash.code ? trash.code : "VAULT_TRASH_FAILED";
        const reason = describeTrashFailure(code, typeof trash.message === "string" ? trash.message : "");
        // P2-9: keep the real trash/file failure code + reason (sanitized), never dress it up
        // as "version updated / modified".
        slice.commitError = safeMessage(`撤回失败：${reason}`, "撤回失败");
        this.addMetaError(runId, `未撤回 ${slice.relPath}：${reason}`, slice.relPath);
        trashFailures.push({ relPath: slice.relPath, code, reason });
        skippedDetails.push({ relPath: slice.relPath, category: "trash_failed", code, reason });
        continue;
      }
      slice.commitState = "rolled_back";
      slice.commitError = undefined;
      if (slice.memoryEntryId) retainedMemories.push(slice.memoryEntryId);
      this.controlDb.prepare("DELETE FROM sf_memory_intake_hashes WHERE content_sha256 = ? AND doc_id = ?").run(slice.contentSha256, slice.docId);
      this.controlDb.prepare("DELETE FROM sf_memory_intake_ledger WHERE doc_key = ? AND doc_id = ?").run(this.docKey(meta.folder_slug, slice.relPath), slice.docId);
      this.controlDb.prepare("DELETE FROM sf_memory_intake_receipts WHERE run_id = ? AND content_sha256 = ?").run(runId, slice.contentSha256);
    }
    const totalRolled = slices.filter((s) => s.commitState === "rolled_back").length;
    const reasonParts: string[] = [];
    if (changedSkipped > 0) reasonParts.push(`${changedSkipped} 篇版本已更新或内容已被修改`);
    if (trashFailures.length > 0) {
      const codes = [...new Set(trashFailures.map((f) => f.code))].join("、");
      reasonParts.push(`${trashFailures.length} 篇因文件或回收站错误未撤回（${codes}）`);
    }
    const skippedReason = reasonParts.join("；");
    let message: string;
    if (totalRolled > 0) {
      message = skippedDocs > 0
        ? `已撤回 ${totalRolled} 篇，${skippedDocs} 篇未撤回：${skippedReason}。`
        : `已撤回 ${totalRolled} 篇。`;
      if (trashFailures.length > 0) message += "可稍后重试撤回剩余文档。";
    } else {
      message = `没有可撤回的文档：${skippedReason || "没有处于可撤回状态的文档"}。`;
      if (trashFailures.length > 0) message += "可稍后重试。";
    }
    message = safeMessage(message, "撤回未完成，请稍后重试。");
    const status = totalRolled > 0 ? "rolled_back" : row.status;
    this.writeSlices(runId, slices);
    this.controlDb.prepare("UPDATE sf_ingest_runs SET status = ?, stage_label = ?, updated_at = ? WHERE run_id = ?").run(status, message, this.now(), runId);
    const record = {
      rolledBackDocs: totalRolled,
      skippedDocs,
      retainedMemoryEntryIds: [...new Set(retainedMemories)],
      message,
      skipped: skippedDetails,
    };
    this.controlDb.prepare("UPDATE sf_memory_intake_runs SET rollback_json = ?, updated_at = ? WHERE run_id = ?").run(JSON.stringify(record), this.now(), runId);
    return this.getStatus(runId);
  }
}

/** Helper used by routes/tests: human-readable label for one item kind. */
export function memoryIntakeKindLabel(kind: MemoryIntakeKind): string {
  return kindLabel(kind);
}
