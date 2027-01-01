/**
 * W3 设置与备份中心 · 前端接口封装（只走 /superfish/api/w3/storage 新路由）。
 * 所有请求同源携带 Cookie（credentials: same-origin）；读走 fetchSuperfish 的 SWR 缓存。
 */
import { fetchSuperfish, type FetchResult } from "../../../api.ts";

export interface W3UsageEntry {
  readonly key: string;
  readonly label: string;
  readonly path: string;
  readonly kind: "file" | "dir";
  readonly exists: boolean;
  readonly bytes: number;
  readonly files: number;
  readonly truncated: boolean;
}

export interface W3UsageReport {
  readonly generatedAt: string;
  readonly dataDir: string;
  readonly entries: readonly W3UsageEntry[];
  readonly totalBytes: number;
  readonly dataDirBytes: number;
  readonly dataDirTruncated: boolean;
  readonly scannedEntries: number;
  readonly truncated: boolean;
  readonly scanMs: number;
  readonly disk: { readonly availableBytes: number; readonly totalBytes: number; readonly probed: boolean } | null;
  readonly limits: { readonly maxDepth: number; readonly maxEntries: number };
}

export interface W3ExternalRoot {
  readonly alias: string;
  readonly kind: string;
  readonly absPath: string;
  readonly health: { readonly status: string; readonly message: string; readonly drift: boolean };
}

export interface W3StorageOverview {
  readonly generatedAt: string;
  readonly storageRoot: string;
  readonly backupRoot: string;
  readonly sandboxRoot: string;
  readonly usage: W3UsageReport;
  readonly externalRoots: readonly W3ExternalRoot[];
}

export interface W3BackupSummary {
  readonly backupId: string;
  readonly createdAt: string;
  readonly label: string | null;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly databaseSizes: { readonly control: number; readonly memory: number; readonly corpus: number };
  readonly manifestSha256: string;
  readonly verified: boolean | null;
  readonly mismatches: readonly string[];
  readonly warnings: readonly string[];
}

export interface W3BackupList {
  readonly root: string;
  readonly count: number;
  readonly backups: readonly W3BackupSummary[];
}

export interface W3BackupManifestFile {
  readonly kind: string;
  readonly relPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface W3BackupRunResult {
  readonly ok: true;
  readonly backupId: string;
  readonly backupDir: string;
  readonly manifestSha256: string;
  readonly createdAt: string;
  readonly durationMs: number;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly databaseSizes: { readonly control: number; readonly memory: number; readonly corpus: number };
  readonly warnings: readonly string[];
  readonly manifest: { readonly files: readonly W3BackupManifestFile[] };
}

export interface W3DrillCriterion {
  readonly criterion: number;
  readonly label: string;
  readonly status: "pass" | "fail";
  readonly ok: boolean;
  readonly detailZh: string;
}

export interface W3DrillReport {
  readonly drillId: string;
  readonly backupId: string;
  readonly at: string;
  readonly ok: boolean;
  readonly code: string | null;
  readonly replayed: boolean;
  readonly durationMs: number;
  readonly criteria: readonly W3DrillCriterion[];
  readonly mismatches: readonly string[];
  readonly warnings: readonly string[];
  readonly sandboxCleaned: boolean;
  readonly sandboxDir: string;
}

export interface W3CapabilityItem {
  readonly capabilityId: string;
  readonly toolName: string;
  readonly nameZh: string;
  readonly purposeZh: string;
  readonly riskLevel: string;
  readonly riskReasonZh: string;
  readonly enabled: boolean;
  readonly defaultPolicy: string;
  readonly activeRuleId: string | null;
  readonly activeEffect: string | null;
}

export interface W3CapabilityRule {
  readonly ruleId: string;
  readonly capabilityPattern: string;
  readonly effect: string;
  readonly priority: number;
  readonly requireTicket: boolean;
  readonly scopeFilter: readonly string[];
  readonly enabled: boolean;
}

export interface W3CapabilityLayers {
  readonly generatedAt: string;
  readonly counts: { readonly total: number; readonly L0: number; readonly L1: number; readonly L2: number };
  readonly layers: {
    readonly L0: { readonly label: string; readonly items: readonly W3CapabilityItem[] };
    readonly L1: { readonly label: string; readonly items: readonly W3CapabilityItem[] };
    readonly L2: { readonly label: string; readonly items: readonly W3CapabilityItem[] };
  };
  readonly rules: readonly W3CapabilityRule[];
}

export interface W3RuntimeState {
  readonly nodes: readonly Record<string, unknown>[];
  readonly models: readonly Record<string, unknown>[];
  readonly probeRuns: readonly Record<string, unknown>[];
  readonly environment: W3EnvironmentProbe | null;
  readonly executors: readonly Record<string, unknown>[];
}

export interface W3EnvironmentItem {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly available: boolean;
  readonly version: string | null;
  readonly path: string | null;
  readonly detail: string;
}

export interface W3EnvironmentProbe {
  readonly probedAt: string;
  readonly platform: string;
  readonly arch: string;
  readonly items: readonly W3EnvironmentItem[];
  readonly missingCount: number;
  readonly suggestions: readonly { readonly id: string; readonly tone: string; readonly text: string }[];
}

function post<T>(path: string, body: unknown, timeoutMs = 120_000): Promise<FetchResult<T>> {
  return fetchSuperfish<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
    credentials: "same-origin",
    timeoutMs,
  });
}

export const w3StorageApi = {
  overview: (): Promise<FetchResult<W3StorageOverview>> =>
    fetchSuperfish<W3StorageOverview>("/w3/storage/overview", { credentials: "same-origin", timeoutMs: 60_000 }),
  backupList: (verify: boolean): Promise<FetchResult<W3BackupList>> =>
    fetchSuperfish<W3BackupList>(`/w3/storage/backup/list${verify ? "?verify=1" : ""}`, {
      credentials: "same-origin",
      timeoutMs: 120_000,
    }),
  backupRun: (label?: string): Promise<FetchResult<W3BackupRunResult>> =>
    post<W3BackupRunResult>("/w3/storage/backup/run", label ? { label } : {}),
  backupVerify: (backupId: string): Promise<FetchResult<{ ok: boolean; backupId: string; verified: boolean; mismatches: string[]; warnings: string[] }>> =>
    post("/w3/storage/backup/verify", { backupId }),
  backupDrill: (backupId: string): Promise<FetchResult<W3DrillReport>> =>
    post<W3DrillReport>("/w3/storage/backup/restore-drill", { backupId }, 180_000),
  backupDrills: (): Promise<FetchResult<{ records: readonly W3DrillReport[] }>> =>
    fetchSuperfish("/w3/storage/backup/drills", { credentials: "same-origin" }),
  capabilityLayers: (): Promise<FetchResult<W3CapabilityLayers>> =>
    fetchSuperfish<W3CapabilityLayers>("/w3/storage/capabilities/layers", { credentials: "same-origin" }),
  capabilityToggle: (capabilityId: string, enabled: boolean): Promise<FetchResult<{ capabilityId: string; enabled: boolean }>> =>
    post("/w3/storage/capabilities/toggle", { capabilityId, enabled }),
  capabilityBatchToggle: (capabilityIds: readonly string[], enabled: boolean): Promise<FetchResult<{ updated: number; total: number; failed: string[] }>> =>
    post("/w3/storage/capabilities/batch-toggle", { capabilityIds, enabled }),
  capabilityPolicyRule: (input: {
    readonly capabilityId: string;
    readonly effect: string;
    readonly priority?: number;
    readonly requireTicket?: boolean;
    readonly scopeFilter?: readonly string[];
  }): Promise<FetchResult<{ ruleId: string; capabilityId: string; effect: string; saved: boolean }>> =>
    post("/w3/storage/capabilities/policy-rule", input),
  runtimeState: (): Promise<FetchResult<W3RuntimeState>> =>
    fetchSuperfish<W3RuntimeState>("/w3/storage/runtime/state", { credentials: "same-origin" }),
  runtimeProbe: (): Promise<FetchResult<Record<string, unknown>>> => post("/w3/storage/runtime/probe", { scope: "all" }),
  environmentProbe: (): Promise<FetchResult<W3EnvironmentProbe>> =>
    post<W3EnvironmentProbe>("/w3/storage/runtime/environment/probe", {}),
};
