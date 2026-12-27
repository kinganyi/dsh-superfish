/**
 * Cold-start A scanning service: spawns the self-contained onboarding-scanner.mjs
 * worker_threads worker and persists each batch into sf_ob3_scan_runs.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { cleanDisplay, cleanSessions } from "./scan-privacy.ts";
import type { OnboardingBubble, OnboardingSessionSummary } from "../../domain/onboarding/types.ts";
import { SYNTHETIC_ONBOARDING_DIR } from "./seed-preview.ts";

export class OnboardingError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "OnboardingError";
    this.code = code;
    this.status = status;
  }
}

/** Resolve the scanner source .mjs in both vitest (source tree) and built layouts. */
export function resolveOnboardingScannerPath(moduleUrl = import.meta.url): string | null {
  const here = dirname(fileURLToPath(moduleUrl));
  // lib/index.js (installed) or src/app/onboarding (development). Never load worker code from the caller's cwd.
  const candidates = [
    join(here, "host", "assets", "onboarding-scanner.mjs"),
    ...(here.endsWith("onboarding") ? [join(here, "..", "..", "host", "assets", "onboarding-scanner.mjs")] : []),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function diagnostics(p: Record<string, unknown>) {
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
  const stats = { skippedUnreadableCount: count(p.skippedUnreadableCount), skippedTooLargeCount: count(p.skippedTooLargeCount),
    failedDirectoryCount: count(p.failedDirectoryCount), truncatedFileCount: count(p.truncatedFileCount),
    walkTruncated: p.walkTruncated === true, invalidIdCount: count(p.invalidIdCount) };
  return { ...stats, partial: Object.values(stats).some(Boolean) };
}

export interface OnboardingScanServiceOptions {
  readonly db: SqlDatabase;
  readonly dataDir: string;
  readonly now?: () => string;
  readonly realSessionsRoot?: string;
}

export interface ScanProgressView extends ReturnType<typeof diagnostics> {
  readonly warning?: string;
  readonly runId: string;
  readonly state: "running" | "done" | "cancelled";
  readonly scannedMainCount: number;
  readonly totalMainCount: number;
  readonly skippedSubagentCount: number;
  readonly skippedLoopCount: number;
  readonly filteredPercentText: string;
  readonly bubbles: OnboardingBubble[];
  readonly modelBudget: { estimatedTokens: number; maxCostYuan: number; modelLabel: string };
}

export class OnboardingScanService {
  private readonly db: SqlDatabase;
  private readonly dataDir: string;
  private readonly clock: () => string;
  private readonly realSessionsRoot: string | undefined;
  private readonly workers = new Map<string, Worker>();

  constructor(options: OnboardingScanServiceOptions) {
    this.db = options.db;
    this.dataDir = options.dataDir;
    this.clock = options.now ?? (() => new Date().toISOString());
    this.realSessionsRoot = options.realSessionsRoot;
  }

  private syntheticWorkspacesRoot(): string {
    return join(this.dataDir, SYNTHETIC_ONBOARDING_DIR, "workspaces");
  }

  private rootForMode(mode: string): string {
    if (mode === "real_local_free") {
      if (this.realSessionsRoot !== undefined) {
        const root = resolve(this.realSessionsRoot);
        const winDir = process.env.SystemRoot ? resolve(process.env.SystemRoot).toLowerCase() : "";
        if (parse(root).root === root || (winDir && root.toLowerCase() === winDir)) {
          throw new OnboardingError("REAL_SESSIONS_ROOT_TOO_BROAD", "会话目录不能是磁盘根目录或系统目录。", 400);
        }
        if (existsSync(root)) {
          const real = realpathSync(root);
          let realWin = winDir;
          if (winDir && process.env.SystemRoot) {
            try { realWin = realpathSync(process.env.SystemRoot).toLowerCase(); } catch { /* keep resolved */ }
          }
          const rl = real.toLowerCase();
          if (parse(real).root === real || (realWin && (rl === realWin || rl.startsWith(realWin + "\\") || rl.startsWith(realWin + "/")))) {
            throw new OnboardingError("REAL_SESSIONS_ROOT_TOO_BROAD", "会话目录不能是磁盘根目录或系统目录。", 400);
          }
          return real;
        }
        throw new OnboardingError("REAL_SESSIONS_UNAVAILABLE", "授权的会话目录暂时读不到。", 404);
      }
      const envHome = process.env.DSH_HOME ?? "";
      if (envHome.length > 0) {
        const candidate = join(envHome, "sessions");
        if (existsSync(candidate)) return candidate;
      }
      throw new OnboardingError("REAL_SESSIONS_UNAVAILABLE", "本机会话目录暂时读不到，请改用合成示例。", 404);
    }
    const root = this.syntheticWorkspacesRoot();
    if (!existsSync(root)) throw new OnboardingError("SCAN_ROOT_MISSING", "合成样例目录还没有准备好。", 404);
    return root;
  }

  async startScan(input: { mode?: string }) {
    const mode = input.mode;
    if (mode !== "real_local_free" && mode !== "synthetic") throw new OnboardingError("INVALID_SCAN_MODE", "请选择本机会话或合成示例。");
    const rootDir = this.rootForMode(mode);
    const scannerPath = resolveOnboardingScannerPath();
    if (!scannerPath) throw new OnboardingError("SCANNER_ASSET_MISSING", "扫描器文件不在预期位置。", 500);
    const runId = `scan_${randomUUID()}`;
    const ts = this.clock();
    this.db.prepare(
      "INSERT INTO sf_ob3_scan_runs (run_id, mode, state, total_main_count, scanned_main_count, skipped_subagent_count, skipped_loop_count, bubbles_json, sessions_json, redacted_count, filtered_percent_text, error_text, created_at, updated_at, finished_at) VALUES (?, ?, 'running', ?, 0, ?, ?, '[]', '[]', ?, ?, NULL, ?, ?, NULL)",
    ).run(runId, mode, 0, 0, 0, 0, "0%", ts, ts);
    const header = this.spawnWorker(runId, rootDir, scannerPath, mode);
    const stats = mode === "synthetic" ? await header : undefined;
    return { runId, totalsPending: !stats, totalMainCandidates: Number(stats?.totalMainCount ?? 0),
      skippedSubagentCount: Number(stats?.skippedSubagentCount ?? 0), skippedLoopCount: Number(stats?.skippedLoopCount ?? 0) };
  }

  private spawnWorker(runId: string, rootDir: string, scannerPath: string, mode: string) {
    const header = Promise.withResolvers<Record<string, unknown> | undefined>();
    const cancel = () => {
      header.resolve(undefined);
      try { this.db.prepare("UPDATE sf_ob3_scan_runs SET state='cancelled',error_text=?,updated_at=?,finished_at=? WHERE run_id=? AND state='running'")
        .run("扫描未能完成，请重试。", this.clock(), this.clock(), runId); } catch { /* disposed */ }
    };
    let worker: Worker;
    try { worker = new Worker(scannerPath, { workerData: { rootDir, mode, ...(mode === "synthetic" ? { batchSize: 4, batchDelayMs: 20 } : {}) } }); }
    catch { cancel(); throw new OnboardingError("SCAN_START_FAILED", "无法启动扫描。", 500); }
    this.workers.set(runId, worker);
    let lastProgress = 0;
    worker.on("message", ({ type, payload: p }: { type: string; payload: Record<string, unknown> }) => {
      try {
        if (type === "header") { header.resolve(p); return; }
        if (!p || (type !== "batch" && type !== "done")) { cancel(); return; }
        const done = type === "done";
        if (!done && mode !== "synthetic" && Date.now() - lastProgress < 200) return;
        lastProgress = Date.now();
        const sessions = done ? cleanSessions(p.sessions as OnboardingSessionSummary[]) : [];
        const warnings = diagnostics(p);
        const ts = this.clock();
        this.db.prepare(`UPDATE sf_ob3_scan_runs SET state=?, scanned_main_count=?, total_main_count=?, skipped_subagent_count=?,
          skipped_loop_count=?, bubbles_json=?, sessions_json=?, redacted_count=?, filtered_percent_text=?, error_text=?,
          updated_at=?, finished_at=? WHERE run_id=? AND state='running'`).run(done ? "done" : "running",
          done ? sessions.length : Number(p.scannedMainCount), done ? sessions.length : Number(p.totalMainCount),
          Number(p.skippedSubagentCount), Number(p.skippedLoopCount), JSON.stringify(cleanDisplay(p.bubbles ?? [])), JSON.stringify(sessions),
          Number(p.redactedCount), /^\d{1,3}%$/.test(String(p.filteredPercentText)) ? String(p.filteredPercentText) : "0%",
          warnings.partial ? JSON.stringify(warnings) : null, ts, done ? ts : null, runId);
      } catch { cancel(); void worker.terminate(); }
    });
    worker.on("error", cancel);
    worker.on("exit", () => { this.workers.delete(runId); cancel(); });
    return header.promise;
  }

  getProgress(runId: string): ScanProgressView {
    const row = this.db.prepare("SELECT * FROM sf_ob3_scan_runs WHERE run_id = ?").get(runId);
    if (!row) throw new OnboardingError("SCAN_RUN_NOT_FOUND", "这次扫描不存在。", 404);
    let bubbles: OnboardingBubble[] = [];
    try { bubbles = cleanDisplay(JSON.parse(String(row.bubbles_json ?? "[]"))); } catch { bubbles = []; }
    let warnings = diagnostics({});
    try { warnings = diagnostics(JSON.parse(String(row.error_text ?? "{}"))); } catch { /* legacy errors are private */ }
    return {
      runId,
      ...warnings, ...(warnings.partial ? { warning: "部分会话未能读取或内容有截断，请核对扫描范围。" } : {}),
      state: String(row.state) as ScanProgressView["state"],
      scannedMainCount: Number(row.scanned_main_count ?? 0),
      totalMainCount: Number(row.total_main_count ?? 0),
      skippedSubagentCount: Number(row.skipped_subagent_count ?? 0),
      skippedLoopCount: Number(row.skipped_loop_count ?? 0),
      filteredPercentText: String(row.filtered_percent_text ?? "0%"),
      bubbles,
      modelBudget: { estimatedTokens: 12800, maxCostYuan: 3, modelLabel: "本地规则模式（未调用模型）" },
    };
  }

  getScanSessions(runId: string): OnboardingSessionSummary[] {
    const row = this.db.prepare("SELECT sessions_json FROM sf_ob3_scan_runs WHERE run_id = ?").get(runId);
    if (!row) throw new OnboardingError("SCAN_RUN_NOT_FOUND", "这次扫描不存在。", 404);
    try { return cleanSessions(JSON.parse(String(row.sessions_json ?? "[]"))); } catch { return []; }
  }

  /** Explicit maintenance for legacy snapshots. Never rewrite a running worker's state. */
  scrubStoredSnapshots() {
    let cleaned = 0, failed = 0;
    const rows = this.db.prepare("SELECT run_id FROM sf_ob3_scan_runs WHERE state <> 'running'").all();
    for (const { run_id } of rows) {
      try {
        const id = String(run_id), progress = this.getProgress(id), sessions = this.getScanSessions(id);
        const update = this.db.prepare(`UPDATE sf_ob3_scan_runs SET sessions_json=?,bubbles_json=?,error_text=?
          WHERE run_id=? AND state <> 'running'`).run(JSON.stringify(sessions), JSON.stringify(progress.bubbles),
          progress.partial ? JSON.stringify(diagnostics({ ...progress })) : null, id);
        cleaned += Number(update.changes);
      } catch { failed++; }
    }
    return { cleaned, failed };
  }

  dispose(): void {
    const activeIds = [...this.workers.keys()];
    if (activeIds.length > 0) {
      try {
        const ts = this.clock();
        const stmt = this.db.prepare("UPDATE sf_ob3_scan_runs SET state = 'cancelled', error_text = ?, updated_at = ?, finished_at = ? WHERE run_id = ? AND state = 'running'");
        for (const id of activeIds) stmt.run("扫描服务已停止，本次扫描已中止", ts, ts, id);
      } catch { /* best effort */ }
    }
    for (const worker of this.workers.values()) {
      try { void worker.terminate(); } catch { /* ignore */ }
    }
    this.workers.clear();
  }
}
