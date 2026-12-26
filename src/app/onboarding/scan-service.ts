/**
 * Cold-start A scanning service: spawns the self-contained onboarding-scanner.mjs
 * worker_threads worker and persists each batch into sf_ob3_scan_runs.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { buildOnboardingBubbles } from "../../domain/onboarding/cluster.ts";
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

interface ScannerModule {
  scanOnboardingSessions(rootDir: string, options?: Record<string, unknown>): Promise<{
    totalFiles: number;
    totalMainCount: number;
    scannedMainCount: number;
    skippedSubagentCount: number;
    skippedLoopCount: number;
    redactedCount: number;
    bubbles: OnboardingBubble[];
    sessions: OnboardingSessionSummary[];
    totalRecordCount: number;
    filteredRecordCount: number;
    filteredPercentText: string;
  }>;
}

export interface OnboardingScanServiceOptions {
  readonly db: SqlDatabase;
  readonly dataDir: string;
  readonly now?: () => string;
  readonly realSessionsRoot?: string;
}

export interface ScanProgressView {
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

  private async loadScanner(): Promise<ScannerModule> {
    const path = resolveOnboardingScannerPath();
    if (!path) throw new OnboardingError("SCANNER_ASSET_MISSING", "扫描器文件不在预期位置。", 500);
    const mod = await import(pathToFileURL(path).href) as unknown as ScannerModule;
    return mod;
  }

  async startScan(input: { mode?: string }): Promise<{
    runId: string; totalMainCandidates: number; skippedSubagentCount: number; skippedLoopCount: number;
  }> {
    const mode = input.mode === "real_local_free" ? "real_local_free" : "synthetic";
    const rootDir = this.rootForMode(mode);
    const scanner = await this.loadScanner();
    // A quick complete pass gives the exact header counters for the immediate response.
    const preview = await scanner.scanOnboardingSessions(rootDir, { batchSize: 1000 });
    const runId = `scan_${randomUUID()}`;
    const ts = this.clock();
    this.db.prepare(
      "INSERT INTO sf_ob3_scan_runs (run_id, mode, state, total_main_count, scanned_main_count, skipped_subagent_count, skipped_loop_count, bubbles_json, sessions_json, redacted_count, filtered_percent_text, error_text, created_at, updated_at, finished_at) VALUES (?, ?, 'running', ?, 0, ?, ?, '[]', '[]', ?, ?, NULL, ?, ?, NULL)",
    ).run(runId, mode, preview.totalMainCount, preview.skippedSubagentCount, preview.skippedLoopCount, preview.redactedCount, preview.filteredPercentText, ts, ts);

    this.spawnWorker(runId, rootDir);
    return {
      runId,
      totalMainCandidates: preview.totalMainCount,
      skippedSubagentCount: preview.skippedSubagentCount,
      skippedLoopCount: preview.skippedLoopCount,
    };
  }

  private spawnWorker(runId: string, rootDir: string): void {
    const scannerPath = resolveOnboardingScannerPath();
    if (!scannerPath) {
      this.db.prepare("UPDATE sf_ob3_scan_runs SET state = 'cancelled', error_text = ?, updated_at = ? WHERE run_id = ?")
        .run("scanner asset missing", this.clock(), runId);
      return;
    }
    const worker = new Worker(scannerPath, { workerData: { rootDir, batchSize: 4, batchDelayMs: 20 } });
    this.workers.set(runId, worker);
    worker.on("message", (msg: { type?: string; payload?: Record<string, unknown>; message?: string }) => {
      try {
        if (msg.type === "batch" && msg.payload) {
          const p = msg.payload as {
            scannedMainCount?: number; totalMainCount?: number; skippedSubagentCount?: number;
            skippedLoopCount?: number; bubbles?: OnboardingBubble[]; sessions?: OnboardingSessionSummary[];
            redactedCount?: number;
          };
          const bubbles = p.bubbles ?? buildOnboardingBubbles(p.sessions ?? []);
          this.db.prepare(
            "UPDATE sf_ob3_scan_runs SET scanned_main_count = ?, total_main_count = ?, skipped_subagent_count = ?, skipped_loop_count = ?, bubbles_json = ?, sessions_json = ?, redacted_count = ?, updated_at = ? WHERE run_id = ?",
          ).run(
            Number(p.scannedMainCount ?? 0), Number(p.totalMainCount ?? 0), Number(p.skippedSubagentCount ?? 0),
            Number(p.skippedLoopCount ?? 0), JSON.stringify(bubbles), JSON.stringify(p.sessions ?? []),
            Number(p.redactedCount ?? 0), this.clock(), runId,
          );
        } else if (msg.type === "done" && msg.payload) {
          const p = msg.payload as {
            scannedMainCount?: number; totalMainCount?: number; skippedSubagentCount?: number;
            skippedLoopCount?: number; bubbles?: OnboardingBubble[]; sessions?: OnboardingSessionSummary[];
            redactedCount?: number; filteredPercentText?: string;
          };
          this.db.prepare(
            "UPDATE sf_ob3_scan_runs SET state = 'done', scanned_main_count = ?, total_main_count = ?, skipped_subagent_count = ?, skipped_loop_count = ?, bubbles_json = ?, sessions_json = ?, redacted_count = ?, filtered_percent_text = ?, updated_at = ?, finished_at = ? WHERE run_id = ?",
          ).run(
            Number(p.scannedMainCount ?? 0), Number(p.totalMainCount ?? 0), Number(p.skippedSubagentCount ?? 0),
            Number(p.skippedLoopCount ?? 0), JSON.stringify(p.bubbles ?? []), JSON.stringify(p.sessions ?? []),
            Number(p.redactedCount ?? 0), String(p.filteredPercentText ?? "0%"), this.clock(), this.clock(), runId,
          );
        } else if (msg.type === "error") {
          this.db.prepare("UPDATE sf_ob3_scan_runs SET state = 'cancelled', error_text = ?, updated_at = ? WHERE run_id = ?")
            .run(String(msg.message ?? "scan error"), this.clock(), runId);
        }
      } catch { /* the poll will report the persisted state */ }
    });
    worker.on("error", (err: Error) => {
      try {
        this.db.prepare("UPDATE sf_ob3_scan_runs SET state = 'cancelled', error_text = ?, updated_at = ? WHERE run_id = ?")
          .run(String(err.message), this.clock(), runId);
      } catch { /* ignore */ }
    });
    worker.on("exit", (code) => {
      this.workers.delete(runId);
      try {
        this.db.prepare("UPDATE sf_ob3_scan_runs SET state = 'cancelled', error_text = ?, updated_at = ?, finished_at = ? WHERE run_id = ? AND state = 'running'")
          .run(code === 0 ? "扫描工作进程提前结束，未返回完成结果" : `扫描工作进程异常退出（退出码 ${code}）`, this.clock(), this.clock(), runId);
      } catch { /* best effort on worker exit */ }
    });
  }

  getProgress(runId: string): ScanProgressView {
    const row = this.db.prepare("SELECT * FROM sf_ob3_scan_runs WHERE run_id = ?").get(runId);
    if (!row) throw new OnboardingError("SCAN_RUN_NOT_FOUND", "这次扫描不存在。", 404);
    let bubbles: OnboardingBubble[] = [];
    try { bubbles = JSON.parse(String(row.bubbles_json ?? "[]")) as OnboardingBubble[]; } catch { bubbles = []; }
    return {
      runId,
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
    try { return JSON.parse(String(row.sessions_json ?? "[]")) as OnboardingSessionSummary[]; } catch { return []; }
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
