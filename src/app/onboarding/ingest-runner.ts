/**
 * Cold-start B: sf_ingest_runs tracks scanning only. K8 commits and revokes every real object.
 *
 * Design points:
 *  - `stepIngestRun(db, runId, maxSlices)` is a pure synchronous stepper for deterministic
 *    tests; `IngestService` exposes the same logic and an opt-in interval driver for UI demos.
 *  - State lives in sqlite (slices_json / processed_count / used_tokens ...) so rebuilding
 *    the service keeps the cursor. Paused runs never claim new slices; completed slices are
 *    never processed again.
 *  - External file text is untrusted data: we only read text inside the whitelisted directory,
 *    run the P0-08 redactor over it, and never execute or fetch anything the text says.
 */
import { randomUUID } from "node:crypto";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { parseJsonValue as parseJson } from "../../storage/store-helpers.ts";
import type { IngestMemoryPreview, IngestNotePreview, IngestPrivacyReport } from "../../domain/onboarding/types.ts";
import { INGEST_DIRECTORY_NAME } from "./seed-preview.ts";
import { OnboardingError } from "./scan-service.ts";
import { analyzeIngestDirectory, resolveIngestDirectory, type PreviewDirectoryView, type DirectoryHandles } from "./ingest-directory.ts";
export { resolveIngestDirectory, type PreviewDirectoryView, type PreviewFileView } from "./ingest-directory.ts";
import { LegacyPreview } from "./legacy-preview.ts";
import { DirectoryCommit } from "./directory-commit.ts";
import type { IngestBatchPorts } from "../ingest-batch/ingest-batch-service.ts";
export interface IngestSlice {
  readonly sliceId: string;
  readonly fileName: string;
  state: "pending" | "done";
  attempts: number;
  readonly tokenCost: number;
}

export interface IngestRunRow {
  run_id: string; client_request_id: string | null; directory_name: string; directory_path: string;
  status: string; created_at: string; updated_at: string;
  total_files: number; skipped_count: number; pending_files: number;
  slices_json: string; used_tokens: number; max_tokens: number;
  notes_json: string; memory_json: string; privacy_json: string;
  import_batch_id: string | null; imported_docs_count: number; imported_memory_count: number;
  stage_label: string; processed_count: number; progress_percent: number;
}

function stageLabelFor(processed: number, total: number, status: string): string {
  if (status === "paused") return "已暂停";
  if (status === "ready_for_confirm") return "预览并确认入库";
  if (status === "completed") return "已入书房";
  if (status === "budget_stopped") return "预算已到上限，已停止";
  if (status === "failed") return "处理异常已停止，请重试";
  if (processed <= 0) return "本地读取与脱敏";
  if (processed < total) return "本地读取与脱敏 → 提取原文";
  return "待确认";
}

export function stepIngestRun(db: SqlDatabase, runId: string, maxSlices = 1): {
  runId: string; claimed: number; processedSliceIds: string[]; status: string; processedCount: number; usedTokens: number;
} {
  const row = db.prepare("SELECT * FROM sf_ingest_runs WHERE run_id = ?").get(runId) as unknown as IngestRunRow | undefined;
  if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "这次初建记录不存在。", 404);
  const slices = parseJson<IngestSlice[]>(row.slices_json, []);
  if (row.status !== "running") {
    return { runId, claimed: 0, processedSliceIds: [], status: String(row.status), processedCount: Number(row.processed_count), usedTokens: Number(row.used_tokens) };
  }
  let processedCount = Number(row.processed_count);
  let usedTokens = Number(row.used_tokens);
  const processedIds: string[] = [];
  let status = "running";
  let claimed = 0;
  for (let i = 0; i < Math.max(1, maxSlices); i++) {
    const next = slices.find((s) => s.state === "pending");
    if (!next) { status = "ready_for_confirm"; break; }
    if (usedTokens >= Number(row.max_tokens)) { status = "budget_stopped"; break; }
    next.state = "done";
    next.attempts = (next.attempts ?? 0) + 1;
    claimed += 1;
    processedCount += 1;
    processedIds.push(next.sliceId);
    usedTokens += Number(next.tokenCost ?? 0);
    if (usedTokens > Number(row.max_tokens)) { status = "budget_stopped"; break; }
  }
  if (status === "running" && !slices.some((s) => s.state === "pending")) status = "ready_for_confirm";
  const total = Math.max(1, slices.length);
  const progressPercent = Math.min(100, Math.round((processedCount / total) * 100));
  db.prepare(
    "UPDATE sf_ingest_runs SET slices_json = ?, processed_count = ?, used_tokens = ?, status = ?, stage_label = ?, progress_percent = ?, updated_at = ? WHERE run_id = ?",
  ).run(JSON.stringify(slices), processedCount, usedTokens, status, stageLabelFor(processedCount, slices.length, status), progressPercent, new Date().toISOString(), runId);
  return { runId, claimed, processedSliceIds: processedIds, status, processedCount, usedTokens };
}

export interface IngestServiceOptions {
  readonly syntheticPreview?: boolean;
  readonly directoryHandles?: DirectoryHandles;
  readonly ingestPorts?: IngestBatchPorts;
  readonly db: SqlDatabase;
  readonly dataDir: string;
  readonly now?: () => string;
  readonly autoStart?: boolean;
}

function rejectForeignMemoryRun(runId: string): void {
  if (runId.startsWith("mi_")) {
    throw new OnboardingError("INGEST_RUN_FOREIGN", "该运行记录属于录入记忆任务，请从对应入口继续。", 409);
  }
}

export class IngestService {
  private readonly syntheticPreview: boolean;
  private readonly handles?: DirectoryHandles;
  private readonly previewRoots = new Map<string, string>();
  private readonly isolatedFixture: boolean;
  private readonly commit: DirectoryCommit;
  private readonly db: SqlDatabase;
  private readonly dataDir: string;
  private readonly clock: () => string;
  private readonly autoStart: boolean;
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();
  private sliceHook: ((sliceId: string) => void) | null = null;

  constructor(options: IngestServiceOptions) {
    this.handles = options.directoryHandles;
    this.syntheticPreview = options.syntheticPreview === true && !this.handles && !options.ingestPorts;
    this.isolatedFixture = !options.dataDir && !this.handles && !options.ingestPorts;
    this.commit = new DirectoryCommit(options.db, options.ingestPorts);
    this.db = options.db;
    this.dataDir = options.dataDir;
    this.clock = options.now ?? (() => new Date().toISOString());
    this.autoStart = options.autoStart === true;
    if (this.autoStart) {
      // Onboarding memory-intake runs (`mi_*`) share `sf_ingest_runs` but are driven by
      // MemoryIntakeService's model-aware executor. The baseline directory-ingest timer must
      // never claim/step them (it would flip slices to done and the run to ready_for_confirm
      // without summaries). `substr(...) != 'mi_'` mirrors MemoryIntakeService's own filter.
      for (const row of this.db.prepare(
        "SELECT run_id FROM sf_ingest_runs WHERE status='running' AND substr(run_id, 1, 3) != 'mi_'",
      ).all()) {
        this.schedule(String(row.run_id));
      }
    }
  }

  /** Test hook: observe each claimed slice without changing the state machine. */
  setSliceHook(hook: ((sliceId: string) => void) | null): void { this.sliceHook = hook; }

  private authorize(name: string, source?: string, expected?: string) {
    if (source !== undefined && (this.syntheticPreview ? source !== "synthetic" : !["local", "real", "real_local_free"].includes(source))) {
      throw new OnboardingError("DIRECTORY_NOT_AUTHORIZED", "请先授权资料夹。", 403);
    }
    const root = resolveIngestDirectory(this.dataDir, name, this.handles, this.syntheticPreview);
    if ((expected !== undefined && expected !== root) || (this.previewRoots.has(name) && this.previewRoots.get(name) !== root)) {
      throw new OnboardingError("DIRECTORY_REQUEST_CONFLICT", "授权范围已变化，请重新选择资料夹。", 409);
    }
  }

  previewDirectory(input: { source?: string; directoryName?: string }): PreviewDirectoryView {
    this.authorize(input.directoryName ?? "", input.source);
    const analysis = analyzeIngestDirectory(this.dataDir, input.directoryName, this.handles, this.syntheticPreview);
    if (!this.syntheticPreview) this.previewRoots.set(input.directoryName!, analysis.rootDir);
    return analysis.preview;
  }

  startRun(input: { source?: string; directoryName?: string; clientRequestId?: string; maxTokens?: number }): Record<string, unknown> {
    const directoryName = input.directoryName || (this.syntheticPreview ? INGEST_DIRECTORY_NAME : "");
    this.authorize(directoryName, input.source);
    const existing = input.clientRequestId
      ? this.db.prepare("SELECT run_id,directory_name FROM sf_ingest_runs WHERE client_request_id = ?").get(input.clientRequestId)
      : undefined;
    if (existing && existing.directory_name !== directoryName) throw new OnboardingError("DIRECTORY_REQUEST_CONFLICT", "请求对应了不同的资料夹。", 409);
    if (existing) {
      const row = this.row(String(existing.run_id));
      this.authorize(directoryName, input.source, row.directory_path);
      return this.getStatus(row.run_id);
    }
    const analysis = analyzeIngestDirectory(this.dataDir, directoryName, this.handles, this.syntheticPreview);
    const runId = `${this.syntheticPreview ? "preview_" : ""}ing_${randomUUID()}`;
    const ts = this.clock();
    const slices: IngestSlice[] = analysis.files
      .filter((f) => f.status === "pending" || f.status === "redacted")
      .map((f, i) => ({ sliceId: `sl_${i + 1}`, fileName: f.relName, state: "pending", attempts: 0,
        tokenCost: this.syntheticPreview ? 1800 : 0 })); // simulated budget for seeded runs only
    const notes = analysis.notes.map((n) => ({ ...n, id: `${runId}_${n.id}` }));
    const memories = analysis.memories.map((m) => ({ ...m, id: `${runId}_${m.id}` }));
    const maxTokens = Number.isFinite(Number(input.maxTokens)) && Number(input.maxTokens) > 0 ? Number(input.maxTokens) : 100000;
    this.db.prepare(
      "INSERT INTO sf_ingest_runs (run_id, client_request_id, directory_name, directory_path, status, created_at, updated_at, total_files, skipped_count, pending_files, slices_json, used_tokens, max_tokens, notes_json, memory_json, privacy_json, import_batch_id, imported_docs_count, imported_memory_count, stage_label, processed_count, progress_percent) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, NULL, 0, 0, ?, 0, 0)",
    ).run(runId, input.clientRequestId ?? null, directoryName, analysis.rootDir, ts, ts, analysis.preview.totalFiles, analysis.preview.skippedCount, analysis.preview.pendingFiles, JSON.stringify(slices), maxTokens, JSON.stringify(notes), JSON.stringify(memories), JSON.stringify(analysis.privacy), stageLabelFor(0, slices.length, "running"));
    if (this.autoStart) this.schedule(runId);
    return this.getStatus(runId);
  }

  private schedule(runId: string): void {
    // Defense in depth for any public path (e.g. resume on an autoStart baseline service):
    // `mi_*` runs are only scheduled by MemoryIntakeService, never by the baseline timer.
    if (runId.startsWith("mi_")) return;
    if (this.timers.has(runId)) return;
    const timer = setInterval(() => {
      try {
        const st = this.getStatus(runId);
        if (st.status !== "running") { clearInterval(timer); this.timers.delete(runId); return; }
        this.step(runId, 1);
      } catch {
        clearInterval(timer);
        this.timers.delete(runId);
        try {
          this.db.prepare("UPDATE sf_ingest_runs SET status = 'failed', stage_label = ?, updated_at = ? WHERE run_id = ? AND status = 'running'")
            .run("处理异常已停止，请重试", new Date().toISOString(), runId);
        } catch { /* interval callback must never throw */ }
      }
    }, 15);
    timer.unref?.();
    this.timers.set(runId, timer);
  }

  step(runId: string, maxSlices = 1): ReturnType<typeof stepIngestRun> {
    const before = this.db.prepare("SELECT slices_json FROM sf_ingest_runs WHERE run_id = ?").get(runId);
    const beforeSlices = parseJson<IngestSlice[]>(before?.slices_json, []);
    const pendingBefore = new Set(beforeSlices.filter((s) => s.state === "pending").map((s) => s.sliceId));
    const out = stepIngestRun(this.db, runId, maxSlices);
    if (this.sliceHook) for (const id of out.processedSliceIds) if (pendingBefore.has(id)) this.sliceHook(id);
    return out;
  }

  getStatus(runId: string): Record<string, unknown> {
    const row = this.db.prepare("SELECT * FROM sf_ingest_runs WHERE run_id = ?").get(runId) as unknown as IngestRunRow | undefined;
    if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "这次初建记录不存在。", 404);
    const notes = parseJson<IngestNotePreview[]>(row.notes_json, []);
    const memories = parseJson<IngestMemoryPreview[]>(row.memory_json, []);
    const privacy = parseJson<IngestPrivacyReport>(row.privacy_json, {
      redactedCount: 0, secretFilesRedacted: 0, filteredSubagentCount: 0, injectionAttemptBlocked: false, blacklistSkippedCount: 0,
    });
    return {
      runId: row.run_id,
      status: row.status,
      directoryName: row.directory_name,
      totalFiles: Number(row.total_files),
      skippedCount: Number(row.skipped_count),
      pendingFiles: Number(row.pending_files),
      stageLabel: row.stage_label,
      progressPercent: Number(row.progress_percent),
      processedCount: Number(row.processed_count),
      usedTokens: Number(row.used_tokens),
      maxTokens: Number(row.max_tokens),
      notesPreview: notes,
      memoryPreview: memories,
      privacyReport: privacy,
      ...(row.import_batch_id ? { importBatchId: row.import_batch_id } : {}),
      ...(row.import_batch_id ? { importedDocsCount: Number(row.imported_docs_count), importedMemoryCount: Number(row.imported_memory_count) } : {}),
    };
  }

  pause(runId: string): Record<string, unknown> {
    const row = this.db.prepare("SELECT status FROM sf_ingest_runs WHERE run_id = ?").get(runId);
    if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "这次初建记录不存在。", 404);
    if (String(row.status) === "running") {
      this.db.prepare("UPDATE sf_ingest_runs SET status = 'paused', stage_label = ?, updated_at = ? WHERE run_id = ?").run("已暂停", this.clock(), runId);
    }
    return this.getStatus(runId);
  }

  resume(runId: string): Record<string, unknown> {
    rejectForeignMemoryRun(runId);
    const row = this.db.prepare("SELECT status FROM sf_ingest_runs WHERE run_id = ?").get(runId);
    if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "这次初建记录不存在。", 404);
    if (String(row.status) === "paused") {
      this.db.prepare("UPDATE sf_ingest_runs SET status = 'running', stage_label = ?, updated_at = ? WHERE run_id = ?").run("本地读取与脱敏 → 提取原文", this.clock(), runId);
      if (this.autoStart) this.schedule(runId);
    }
    return this.getStatus(runId);
  }

  private row(runId: string) {
    const row = this.db.prepare("SELECT * FROM sf_ingest_runs WHERE run_id=?").get(runId) as unknown as IngestRunRow;
    if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "找不到初建记录。", 404);
    if (runId.startsWith("preview_ing_") !== this.syntheticPreview) throw new OnboardingError("INGEST_MODE_MISMATCH", "请回到原来的资料环境。", 409);
    return row;
  }

  confirm(runId: string, notes: readonly string[], memories: readonly string[], actor: OwnerAttribution4) {
    rejectForeignMemoryRun(runId);
    const row = this.row(runId);
    if (this.syntheticPreview || (!row.directory_path && this.isolatedFixture)) return new LegacyPreview(this.db, this.clock).confirm(runId, notes, memories, actor);
    this.authorize(row.directory_name, undefined, row.directory_path);
    return this.commit.confirm(row, notes, memories, actor);
  }

  rollback(runId: string, actor: OwnerAttribution4) {
    rejectForeignMemoryRun(runId);
    const row = this.row(runId);
    if (this.syntheticPreview || (!row.directory_path && this.isolatedFixture)) return new LegacyPreview(this.db, this.clock).rollback(runId, actor);
    return this.commit.rollback(runId, actor);
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
  }
}

export interface OwnerAttribution4 {
  readonly actor: string;
  readonly onBehalfOf: string;
  readonly recordedBy: string;
  readonly delegationRef: string;
}
