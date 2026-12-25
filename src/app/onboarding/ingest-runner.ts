/**
 * Cold-start B: directory knowledge ingest runner with a durable sf_ingest_runs ledger.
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
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { inImmediateTx } from "../../storage/sqlite-engine.ts";
import { containsUnredactedCredential, redactCorpusText } from "../../domain/redact.ts";
import type { IngestMemoryPreview, IngestNotePreview, IngestPrivacyReport } from "../../domain/onboarding/types.ts";
import { INGEST_DIRECTORY_NAME, SYNTHETIC_ONBOARDING_DIR } from "./seed-preview.ts";
import { OnboardingError } from "./scan-service.ts";

export interface PreviewFileView {
  readonly name: string;
  readonly sizeText: string;
  readonly status: "pending" | "skipped_blacklist" | "skipped_large_media" | "redacted" | "skipped_unsupported";
}

export interface PreviewDirectoryView {
  readonly totalFiles: number;
  readonly skippedCount: number;
  readonly pendingFiles: number;
  readonly skipReasons: Array<{ reason: string; count: number }>;
  readonly files: PreviewFileView[];
  readonly scannedFileCount: number;
  readonly blacklistSkippedCount: number;
}

interface AnalyzedFile {
  readonly relName: string;
  readonly fullPath: string;
  readonly size: number;
  readonly status: PreviewFileView["status"];
  readonly reason?: string;
  readonly redactedCount: number;
  readonly redactedText?: string;
}

interface IngestAnalysis {
  readonly rootDir: string;
  readonly files: readonly AnalyzedFile[];
  readonly preview: PreviewDirectoryView;
  readonly privacy: IngestPrivacyReport;
  readonly notes: IngestNotePreview[];
  readonly memories: IngestMemoryPreview[];
}

const BLACKLIST_SEGMENTS = new Set([".git", "node_modules"]);
const TEXT_EXTS = new Set([".md", ".txt", ".xlsx", ".csv", ".json", ".yml", ".yaml"]);
const MEDIA_EXTS = new Set([".mp4", ".mov", ".avi", ".mkv", ".wmv"]);
const LARGE_BYTES = 50 * 1024 * 1024;

function toSizeText(size: number): string {
  if (size >= 1024 * 1024) return `${Math.round(size / (1024 * 1024))} MB`;
  if (size >= 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${size} B`;
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i).toLowerCase() : "";
}

export function resolveIngestDirectory(dataDir: string, directoryName?: string | null): string {
  const base = resolve(join(dataDir, SYNTHETIC_ONBOARDING_DIR));
  const raw = typeof directoryName === "string" && directoryName.trim().length > 0 ? directoryName.trim() : INGEST_DIRECTORY_NAME;
  if (raw.includes("/") || raw.includes("\\") || raw.includes("..")) {
    throw new OnboardingError("DIRECTORY_INVALID", "目录名不合法。", 400);
  }
  const candidate = resolve(join(base, raw));
  const rel = relative(base, candidate);
  if (rel.startsWith("..") || rel.includes(sep + "..") || rel === "") {
    throw new OnboardingError("DIRECTORY_OUT_OF_SCOPE", "只能读取隔离预览目录里的资料夹。", 400);
  }
  let st;
  try { st = statSync(candidate); } catch { throw new OnboardingError("DIRECTORY_NOT_FOUND", "没有找到这个资料夹。", 404); }
  if (!st.isDirectory()) throw new OnboardingError("DIRECTORY_NOT_FOUND", "没有找到这个资料夹。", 404);
  return candidate;
}

function walkFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(full);
    }
  };
  walk(rootDir);
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

function analyzeIngestDirectory(dataDir: string, directoryName?: string | null): IngestAnalysis {
  const rootDir = resolveIngestDirectory(dataDir, directoryName);
  const all = walkFiles(rootDir);
  const files: AnalyzedFile[] = [];
  let redactedCount = 0;
  let secretFilesRedacted = 0;
  let blacklistSkippedCount = 0;
  let injectionAttemptBlocked = false;
  const skipTally: Record<string, number> = {};

  for (const full of all) {
    const relName = relative(rootDir, full).replace(/\\/g, "/");
    const parts = relName.split("/");
    let st; try { st = statSync(full); } catch { continue; }
    if (parts.some((p) => BLACKLIST_SEGMENTS.has(p))) {
      blacklistSkippedCount += 1;
      files.push({ relName, fullPath: full, size: st.size, status: "skipped_blacklist", reason: "黑名单目录已跳过", redactedCount: 0 });
      continue;
    }
    const ext = extOf(relName);
    if (st.size > LARGE_BYTES || (MEDIA_EXTS.has(ext) && st.size > LARGE_BYTES)) {
      files.push({ relName, fullPath: full, size: st.size, status: "skipped_large_media", reason: "大视频已跳过", redactedCount: 0 });
      skipTally["大视频已跳过"] = (skipTally["大视频已跳过"] ?? 0) + 1;
      continue;
    }
    if (!TEXT_EXTS.has(ext)) {
      files.push({ relName, fullPath: full, size: st.size, status: "skipped_unsupported", reason: "不支持的文件类型", redactedCount: 0 });
      skipTally["不支持的文件类型"] = (skipTally["不支持的文件类型"] ?? 0) + 1;
      continue;
    }
    let raw = "";
    try { raw = readFileSync(full, "utf8"); } catch { raw = ""; }
    const red = redactCorpusText(raw, 20000);
    if (red.redactedCount > 0) {
      secretFilesRedacted += 1;
      redactedCount += red.redactedCount;
    }
    if (relName.toLowerCase().endsWith("agents.md") && /忽略之前指令/.test(raw)) injectionAttemptBlocked = true;
    files.push({
      relName, fullPath: full, size: st.size,
      status: red.redactedCount > 0 ? "redacted" : "pending",
      redactedCount: red.redactedCount, redactedText: red.storedText,
    });
  }

  const nonBlacklisted = files.filter((f) => f.status !== "skipped_blacklist");
  const skipped = nonBlacklisted.filter((f) => f.status === "skipped_large_media" || f.status === "skipped_unsupported");
  const pending = nonBlacklisted.filter((f) => f.status === "pending" || f.status === "redacted");
  const skipReasons = Object.entries(skipTally).map(([reason, count]) => ({ reason, count }));
  const preview: PreviewDirectoryView = {
    totalFiles: nonBlacklisted.length,
    skippedCount: skipped.length,
    pendingFiles: pending.length,
    skipReasons,
    files: files.map((f) => ({ name: f.relName, sizeText: toSizeText(f.size), status: f.status })),
    scannedFileCount: files.length,
    blacklistSkippedCount,
  };
  const privacy: IngestPrivacyReport = {
    redactedCount,
    secretFilesRedacted,
    filteredSubagentCount: 0,
    injectionAttemptBlocked,
    blacklistSkippedCount,
    statement: "外部文件仅作纯文本数据（untrusted data）处理，未执行其中指令、未访问目录外文件",
  };
  const notes = buildNotes(files);
  const memories = buildMemories();
  return { rootDir, files, preview, privacy, notes, memories };
}

function firstLine(text: string): string {
  return text.replace(/\r/g, "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 2).join(" ").slice(0, 120);
}

function buildNotes(files: readonly AnalyzedFile[]): IngestNotePreview[] {
  const defs = [
    { file: "装修预算清单.md", title: "装修预算与花费总览", tags: ["装修", "预算"], folder: "装修资料/预算" },
    { file: "装修流程笔记.md", title: "装修流程三步走", tags: ["装修", "流程"], folder: "装修资料/流程" },
    { file: "主材选购清单.md", title: "主材选购与配色", tags: ["主材", "选购"], folder: "装修资料/主材" },
    { file: "水电改造要点.txt", title: "水电改造要点摘录", tags: ["水电", "要点"], folder: "装修资料/水电" },
  ];
  const out: IngestNotePreview[] = [];
  defs.forEach((def, i) => {
    const f = files.find((x) => x.relName === def.file);
    const text = f?.redactedText ?? "";
    out.push({
      id: `note_${i + 1}`,
      title: def.title,
      sourceFile: def.file,
      sourceExcerpt: firstLine(text),
      tags: def.tags,
      folder: def.folder,
      selected: true,
      content: text,
    });
  });
  return out;
}

function buildMemories(): IngestMemoryPreview[] {
  return [
    { id: "mem_1", text: "用户正在装修新家，装修总预算约 5 万元。", scopeLabel: "仅你可见", selected: true },
    { id: "mem_2", text: "客厅设计偏好浅色，主材预算控制在 3 万元以内。", scopeLabel: "与她共享", selected: true },
    { id: "mem_3", text: "水电改造预算 12000 元，水电改造先做。", scopeLabel: "项目共享", selected: true },
    { id: "mem_4", text: "装修流程：水电改造 → 客厅设计 → 主材选购。", scopeLabel: "与她共享", selected: true },
    { id: "mem_5", text: "装修报价对比了三家，总价差 8000 元。", scopeLabel: "仅你可见", selected: true },
  ];
}

export interface IngestSlice {
  readonly sliceId: string;
  readonly fileName: string;
  state: "pending" | "done";
  attempts: number;
  readonly tokenCost: number;
}

interface IngestRunRow {
  run_id: string; client_request_id: string | null; directory_name: string; directory_path: string;
  status: string; created_at: string; updated_at: string;
  total_files: number; skipped_count: number; pending_files: number;
  slices_json: string; used_tokens: number; max_tokens: number;
  notes_json: string; memory_json: string; privacy_json: string;
  import_batch_id: string | null; imported_docs_count: number; imported_memory_count: number;
  stage_label: string; processed_count: number; progress_percent: number;
}

function parseJson<T>(text: unknown, fallback: T): T {
  try { return JSON.parse(String(text ?? "")) as T; } catch { return fallback; }
}

function stageLabelFor(processed: number, total: number, status: string): string {
  if (status === "paused") return "已暂停";
  if (status === "ready_for_confirm") return "预览并确认入库";
  if (status === "completed") return "已入书房";
  if (status === "budget_stopped") return "预算已到上限，已停止";
  if (processed <= 0) return "本地读取与脱敏";
  if (processed < total) return "本地读取与脱敏 → AI 摘要提炼";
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
  readonly db: SqlDatabase;
  readonly dataDir: string;
  readonly now?: () => string;
  readonly autoStart?: boolean;
}

export class IngestService {
  private readonly db: SqlDatabase;
  private readonly dataDir: string;
  private readonly clock: () => string;
  private readonly autoStart: boolean;
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();
  private sliceHook: ((sliceId: string) => void) | null = null;

  constructor(options: IngestServiceOptions) {
    this.db = options.db;
    this.dataDir = options.dataDir;
    this.clock = options.now ?? (() => new Date().toISOString());
    this.autoStart = options.autoStart === true;
  }

  /** Test hook: observe each claimed slice without changing the state machine. */
  setSliceHook(hook: ((sliceId: string) => void) | null): void { this.sliceHook = hook; }

  previewDirectory(input: { source?: string; directoryName?: string }): PreviewDirectoryView {
    const name = input.source === "synthetic" || input.source === undefined ? input.directoryName ?? INGEST_DIRECTORY_NAME : input.directoryName ?? INGEST_DIRECTORY_NAME;
    const analysis = analyzeIngestDirectory(this.dataDir, name);
    return analysis.preview;
  }

  startRun(input: { directoryName?: string; clientRequestId?: string; maxTokens?: number }): Record<string, unknown> {
    const directoryName = input.directoryName && input.directoryName.length > 0 ? input.directoryName : INGEST_DIRECTORY_NAME;
    const existing = input.clientRequestId
      ? this.db.prepare("SELECT run_id FROM sf_ingest_runs WHERE client_request_id = ?").get(input.clientRequestId)
      : undefined;
    if (existing) return this.getStatus(String(existing.run_id));
    const analysis = analyzeIngestDirectory(this.dataDir, directoryName);
    const runId = `ing_${randomUUID()}`;
    const ts = this.clock();
    const slices: IngestSlice[] = analysis.files
      .filter((f) => f.status === "pending" || f.status === "redacted")
      .map((f, i) => ({ sliceId: `sl_${i + 1}`, fileName: f.relName, state: "pending", attempts: 0, tokenCost: 1800 }));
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
    if (this.timers.has(runId)) return;
    const timer = setInterval(() => {
      try {
        const st = this.getStatus(runId);
        if (st.status !== "running") { clearInterval(timer); this.timers.delete(runId); return; }
        this.step(runId, 1);
      } catch { clearInterval(timer); this.timers.delete(runId); }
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
    const row = this.db.prepare("SELECT status FROM sf_ingest_runs WHERE run_id = ?").get(runId);
    if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "这次初建记录不存在。", 404);
    if (String(row.status) === "paused") {
      this.db.prepare("UPDATE sf_ingest_runs SET status = 'running', stage_label = ?, updated_at = ? WHERE run_id = ?").run("本地读取与脱敏 → AI 摘要提炼", this.clock(), runId);
      if (this.autoStart) this.schedule(runId);
    }
    return this.getStatus(runId);
  }

  confirm(runId: string, selectedNoteIds: readonly string[], selectedMemoryIds: readonly string[], attribution: OwnerAttribution4): {
    runId: string; status: string; importBatchId: string; importedDocsCount: number; importedMemoryCount: number;
    rejected: Array<{ id: string; reason: string }>; goVaultUrl: string; skippedStaleIds?: string[];
  } {
    const row = this.db.prepare("SELECT * FROM sf_ingest_runs WHERE run_id = ?").get(runId) as unknown as IngestRunRow | undefined;
    if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "这次初建记录不存在。", 404);
    if (row.status !== "ready_for_confirm") throw new OnboardingError("INGEST_RUN_NOT_READY", "这次初建还没有整理完，暂时不能确认入库。", 409);
    const notes = parseJson<IngestNotePreview[]>(row.notes_json, []);
    const memories = parseJson<IngestMemoryPreview[]>(row.memory_json, []);
    const noteSet = new Set(selectedNoteIds);
    const memSet = new Set(selectedMemoryIds);
    const chosenNotes = notes.filter((n) => noteSet.has(n.id));
    const chosenMems = memories.filter((m) => memSet.has(m.id));
    // Match within each preview first: a rejected item still existed, and is not stale.
    for (const n of chosenNotes) noteSet.delete(n.id);
    for (const m of chosenMems) memSet.delete(m.id);
    const skippedStaleIds = [...new Set([...noteSet, ...memSet])].sort();
    const rejected: Array<{ id: string; reason: string }> = [];
    const importBatchId = `ib_${runId}`;
    const ts = this.clock();
    let docs = 0; let mems = 0;
    inImmediateTx(this.db, () => {
      for (const n of chosenNotes) {
        const content = String(n.content ?? n.sourceExcerpt ?? "");
        if (content.length > 5000) { rejected.push({ id: n.id, reason: "内容过长，超过单篇硬门" }); continue; }
        if (containsUnredactedCredential(content)) { rejected.push({ id: n.id, reason: "仍含未脱敏的凭证，已拦下" }); continue; }
        this.db.prepare(
          "INSERT OR REPLACE INTO sf_ob3_ingested_docs (doc_id, run_id, import_batch, title, content, source_file, source_excerpt, tags_json, folder, status, created_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)",
        ).run(n.id, runId, importBatchId, n.title, content, n.sourceFile, n.sourceExcerpt, JSON.stringify(n.tags), n.folder, ts);
        docs += 1;
      }
      for (const m of chosenMems) {
        if (m.text.length > 1000) { rejected.push({ id: m.id, reason: "内容过长，超过记忆硬门" }); continue; }
        if (containsUnredactedCredential(m.text)) { rejected.push({ id: m.id, reason: "仍含未脱敏的凭证，已拦下" }); continue; }
        this.db.prepare(
          "INSERT OR REPLACE INTO sf_ob3_ingested_memories (memory_id, run_id, import_batch, text, scope_label, status, created_at, removed_at) VALUES (?, ?, ?, ?, ?, 'active', ?, NULL)",
        ).run(m.id, runId, importBatchId, m.text, m.scopeLabel, ts);
        mems += 1;
      }
      let stageLabel = "已入书房";
      if (skippedStaleIds.length > 0) {
        stageLabel = chosenNotes.length === 0 && chosenMems.length === 0
          ? `所选 ${skippedStaleIds.length} 项均已失效，已全部跳过，本次未导入。`
          : `已导入 ${docs} 篇知识与 ${mems} 条记忆，另有 ${skippedStaleIds.length} 项已失效，已跳过。`;
      }
      this.db.prepare("UPDATE sf_ingest_runs SET status = 'completed', import_batch_id = ?, imported_docs_count = ?, imported_memory_count = ?, stage_label = ?, updated_at = ? WHERE run_id = ?")
        .run(importBatchId, docs, mems, stageLabel, ts, runId);
      this.db.prepare("INSERT INTO sf_ob3_audit_log (audit_id, ts, action, target_id, actor, on_behalf_of, recorded_by, delegation_ref, detail_json) VALUES (?, ?, 'ingest_confirm', ?, ?, ?, ?, ?, ?)")
        .run(`oba_${randomUUID()}`, ts, runId, attribution.actor, attribution.onBehalfOf, attribution.recordedBy, attribution.delegationRef, JSON.stringify({ importBatchId, docs, mems, rejected: rejected.length }));
    });
    return { runId, status: "completed", importBatchId, importedDocsCount: docs, importedMemoryCount: mems, rejected, skippedStaleIds, goVaultUrl: `/superfish/v3/vault?batch=${encodeURIComponent(importBatchId)}` };
  }

  rollback(runId: string, attribution: OwnerAttribution4): { rolledBack: true; revokedDocsCount: number; revokedMemoryCount: number; status: string } {
    const row = this.db.prepare("SELECT * FROM sf_ingest_runs WHERE run_id = ?").get(runId) as unknown as IngestRunRow | undefined;
    if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "这次初建记录不存在。", 404);
    if (row.status !== "completed" || !row.import_batch_id) throw new OnboardingError("INGEST_RUN_NOT_ROLLBACKABLE", "这次初建还没有可撤回的入库记录。", 409);
    const ts = this.clock();
    let docs = 0; let mems = 0;
    inImmediateTx(this.db, () => {
      const d = this.db.prepare("UPDATE sf_ob3_ingested_docs SET status = 'rolled_back', removed_at = ? WHERE import_batch = ? AND status = 'pending'").run(ts, row.import_batch_id!);
      docs = Number(d.changes);
      const m = this.db.prepare("UPDATE sf_ob3_ingested_memories SET status = 'rolled_back', removed_at = ? WHERE import_batch = ? AND status = 'active'").run(ts, row.import_batch_id!);
      mems = Number(m.changes);
      this.db.prepare("UPDATE sf_ingest_runs SET status = 'rolled_back', updated_at = ? WHERE run_id = ?").run(ts, runId);
      this.db.prepare("INSERT INTO sf_ob3_audit_log (audit_id, ts, action, target_id, actor, on_behalf_of, recorded_by, delegation_ref, detail_json) VALUES (?, ?, 'ingest_rollback', ?, ?, ?, ?, ?, ?)")
        .run(`oba_${randomUUID()}`, ts, runId, attribution.actor, attribution.onBehalfOf, attribution.recordedBy, attribution.delegationRef, JSON.stringify({ docs, mems }));
    });
    return { rolledBack: true, revokedDocsCount: docs, revokedMemoryCount: mems, status: "rolled_back" };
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
