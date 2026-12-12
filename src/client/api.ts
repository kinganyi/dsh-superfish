/**
 * Browser-side API client for `/superfish/api/*`.
 * Zero stale cache retention: every call sends `cache: 'no-store'` and returns fresh host truth.
 */

export interface ApiEnvelope<T> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly meta: { readonly ts: string; readonly durationMs: number };
}

export interface DbHealthDto {
  readonly db: "control" | "memory" | "corpus";
  readonly ok: boolean;
  readonly version: number;
  readonly migrationsApplied: number;
  readonly journalMode: string;
  readonly foreignKeys: boolean;
  readonly detail: string;
}

export interface HealthDto {
  readonly ok: boolean;
  readonly edition: string;
  readonly dataDir: string;
  readonly checkedAt: string;
  readonly databases: {
    readonly control: DbHealthDto;
    readonly memory: DbHealthDto;
    readonly corpus: DbHealthDto;
  };
  readonly hostServices: ReadonlyArray<{ readonly name: string; readonly present: boolean }>;
  readonly toolsProbe: {
    readonly state: "ok" | "unavailable" | "error";
    readonly count: number;
    readonly reason: string | null;
  };
}

export interface OverviewDto {
  readonly schemaEdition: string;
  readonly dataDir: string;
  readonly flagshipBot: { readonly botId: string; readonly name: string } | null;
  readonly counts: {
    readonly projects: number;
    readonly streams: number;
    readonly docs: number;
    readonly bots: number;
    readonly functions: number;
    readonly functionSteps: number;
    readonly functionCases: number;
    readonly sessions: number;
    readonly activeSessions: number;
    readonly events: number;
    readonly audits: number;
    readonly memories: number;
    readonly vaultDocs: number;
    readonly vaultBrokenLinks: number;
    readonly readyDecisions: number;
    readonly brewingDecisions: number;
    readonly executors: number;
  };
}

export interface DoctorDto {
  readonly ok: boolean;
  readonly checkedAt: string;
  readonly databases: {
    readonly control: DbHealthDto;
    readonly memory: DbHealthDto;
    readonly corpus: DbHealthDto;
  };
  readonly hashCaliber: {
    readonly ok: boolean;
    readonly contentVectorOk: boolean;
    readonly bodyVectorOk: boolean;
  };
  readonly eventChain: {
    readonly ok: boolean;
    readonly total: number;
    readonly verified: number;
    readonly headSeq: number;
    readonly firstBrokenSeq: number | null;
    readonly reason: string | null;
  };
  readonly etlReceiptPresent: boolean;
  readonly notes: readonly string[];
}

export interface HonestProgressDto {
  readonly state: "not_started" | "in_progress" | "done";
  readonly label: string;
  readonly fraction: number | null;
  readonly totalLeaves: number;
  readonly doneLeaves: number;
  readonly activeLeaves: number;
  readonly blockedLeaves: number;
}

export interface ProjectSummaryDto {
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly type: "code" | "content" | "ops" | "mixed";
  readonly contentKind: "video" | "article" | null;
  readonly status: "active" | "paused" | "archived";
  readonly rootPath: string | null;
  readonly defaultBotId: string | null;
  readonly streamCount: number;
  readonly activeSessionCount: number;
  readonly docCount: number;
  readonly progress: HonestProgressDto;
  readonly updatedAt: string;
}

export interface StreamDto {
  readonly streamId: string;
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly status: "active" | "archived";
  readonly progressWeight: number | null;
  readonly weightUpdatedAt: string | null;
  readonly weightUpdatedBy: string | null;
  readonly createdAt: string;
}

export interface DocRecordDto {
  readonly docId: string;
  readonly projectId: string | null;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly path: string;
  readonly title: string;
  readonly kind: string;
  readonly version: number;
  readonly sha256: string;
  readonly status: "active" | "removed";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TimelineMeasureDto {
  readonly progress: number;
  readonly status: string;
  readonly totalLeaves: number;
  readonly parts: {
    readonly done: { readonly fraction: number; readonly leaves: number; readonly titles: readonly string[] };
    readonly active: { readonly fraction: number; readonly leaves: number; readonly titles: readonly string[] };
    readonly pending: { readonly fraction: number; readonly leaves: number; readonly titles: readonly string[] };
    readonly blocked: { readonly fraction: number; readonly leaves: number; readonly titles: readonly string[] };
  };
}

export interface SessionDto {
  readonly sessionUid: string;
  readonly host: string;
  readonly sessionId: string;
  readonly botId: string;
  readonly botName: string;
  readonly projectId: string | null;
  readonly projectKey: string | null;
  readonly streamId: string | null;
  readonly parentSessionUid: string | null;
  readonly cwd: string | null;
  readonly title: string | null;
  readonly status: "opening" | "active" | "idle" | "closed" | "lost";
  readonly timelineSummary: TimelineMeasureDto | null;
  readonly openedAt: string;
  readonly lastSeenAt: string | null;
  readonly closedAt: string | null;
}

export interface PresenceDto {
  readonly sessionUid: string;
  readonly hostSessionId: string;
  readonly projectId: string | null;
  readonly botId: string;
  readonly botName: string;
  readonly writeScopes: readonly string[];
  readonly activeFiles: readonly string[];
  readonly status: "active" | "idle" | "ended";
  readonly lastActivityAt: string;
  readonly updatedAt: string;
}

export interface ScopeOverlapDto {
  readonly sessionA: string;
  readonly sessionB: string;
  readonly scopeA: string;
  readonly scopeB: string;
  readonly reason: string;
}

export interface RoomDto {
  readonly roomId: string;
  readonly projectId: string | null;
  readonly name: string;
  readonly topic: string;
  readonly status: "active" | "archived";
  readonly messageCount: number;
  readonly lastMessageAt: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface RoomMessageDto {
  readonly messageId: string;
  readonly roomId: string;
  readonly sessionUid: string | null;
  readonly botId: string | null;
  readonly botName: string | null;
  readonly actor: string;
  readonly kind: "broadcast" | "handoff" | "status" | "decision";
  readonly body: string;
  readonly refs: readonly string[];
  readonly createdAt: string;
}

export interface ProjectDetailDto {
  readonly project: ProjectSummaryDto;
  readonly goalDoc: (DocRecordDto & {
    readonly content: string;
    readonly versions: readonly DocRecordDto[];
  }) | null;
  readonly streams: readonly StreamDto[];
  readonly docs: readonly DocRecordDto[];
  readonly sessions: readonly SessionDto[];
  readonly timelines: ReadonlyArray<{
    readonly linkId: string;
    readonly dshSessionId: string;
    readonly dshTreeId: string;
    readonly treeTitle: string;
    readonly metrics: TimelineMeasureDto | null;
    readonly syncedAt: string;
  }>;
  readonly presence: readonly PresenceDto[];
  readonly scopeOverlaps: readonly ScopeOverlapDto[];
  readonly rooms: readonly RoomDto[];
}

export interface BotBriefDto {
  readonly botId: string;
  readonly name: string;
  readonly isFlagship: boolean;
  readonly status: string;
}

export interface DocContentDto {
  readonly doc: DocRecordDto;
  readonly content: string;
  readonly diff?: ReadonlyArray<{ readonly kind: "same" | "add" | "remove"; readonly text: string }>;
}

export interface BotVersionDto {
  readonly versionId: string;
  readonly botId: string;
  readonly version: number;
  readonly promptDocId: string | null;
  readonly promptText: string;
  readonly whenText: string;
  readonly expectedText: string;
  readonly avoidText: string;
  readonly avoidFrozen: boolean;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface BotWriterDto {
  readonly writerId: string;
  readonly botId: string;
  readonly sessionUid: string;
  readonly hostSessionId: string | null;
  readonly status: "active" | "transferred_out";
  readonly acquiredAt: string;
  readonly expiresAt: string | null;
}

export interface FunctionBriefDto {
  readonly functionId: string;
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level: "L1" | "L2" | "L3";
  readonly status: "draft" | "review" | "published" | "blocked" | "deprecated" | "retired";
  readonly revision: number;
  readonly failureStreak: number;
  readonly stepCount: number;
  readonly caseCount: number;
  readonly mountedBotCount: number;
  readonly updatedAt: string;
}

export interface BotDetailDto {
  readonly botId: string;
  readonly name: string;
  readonly roleKey: string | null;
  readonly scopeKind: "project" | "org";
  readonly scopeId: string;
  readonly personaRef: string | null;
  readonly memoryScope: string | null;
  readonly status: "active" | "paused" | "retired";
  readonly isFlagship: boolean;
  readonly activeVersion: number;
  readonly avoidFrozen: boolean;
  readonly avoidFrozenAt: string | null;
  readonly avoidFrozenBy: string | null;
  readonly owner: string | null;
  readonly createdAt: string;
  readonly currentVersion: BotVersionDto | null;
  readonly activeWriter: BotWriterDto | null;
  readonly mountedFunctions: readonly FunctionBriefDto[];
}

export interface FunctionDetailDto {
  readonly functionId: string;
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level: "L1" | "L2" | "L3";
  readonly status: "draft" | "review" | "published" | "blocked" | "deprecated" | "retired";
  readonly revision: number;
  readonly covers: readonly string[];
  readonly doesNotCover: readonly string[];
  readonly skillRef: string | null;
  readonly originRoleKey: string | null;
  readonly failureStreak: number;
  readonly blockedReason: string | null;
  readonly body: string;
  readonly steps: ReadonlyArray<{
    readonly stepId: string;
    readonly ordinal: number;
    readonly title: string;
    readonly instruction: string;
    readonly acceptance: string;
    readonly evidenceRequired: boolean;
  }>;
  readonly cases: ReadonlyArray<{
    readonly caseId: string;
    readonly kind: "golden" | "negative" | "calibration" | "regression";
    readonly sourceKind: string;
    readonly title: string;
    readonly expectedBehavior: string;
    readonly avoidBehavior: string;
    readonly status: string;
    readonly createdAt: string;
  }>;
  readonly mountedBots: ReadonlyArray<{ readonly botId: string; readonly name: string; readonly isFlagship: boolean }>;
  readonly updatedAt: string;
}

export interface DelegationPlanDto {
  readonly matched: boolean;
  readonly recommendedBot: {
    readonly botId: string;
    readonly name: string;
    readonly isFlagship: boolean;
    readonly score: number;
    readonly matchReasons: readonly string[];
  } | null;
  readonly candidates: ReadonlyArray<{
    readonly botId: string;
    readonly name: string;
    readonly score: number;
    readonly reasons: readonly string[];
  }>;
  readonly mountedFunctions: readonly FunctionBriefDto[];
  readonly handoffPrompt: string;
}

export interface MemoryEntryDto {
  readonly entryId: string;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly aiVisible: boolean;
  readonly status: string;
  readonly confidence: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly accessCount: number;
  readonly utility: {
    readonly uses: number;
    readonly successes: number;
    readonly failures: number;
    readonly failureStreak: number;
  };
}

export interface VaultDocSummaryDto {
  readonly docId: string;
  readonly rootFingerprint: string;
  readonly relPath: string;
  readonly title: string;
  readonly currentVersion: number;
  readonly presence: string;
  readonly aiVisible: boolean;
  readonly brokenLinkCount: number;
  readonly updatedAt: string;
}

export interface VaultDocDetailDto extends VaultDocSummaryDto {
  readonly body: string;
  readonly frontmatter: Record<string, unknown>;
  readonly outgoingLinks: ReadonlyArray<{
    readonly linkId: string;
    readonly lineNo: number;
    readonly targetRaw: string;
    readonly resolution: string;
    readonly resolvedDocId: string | null;
  }>;
  readonly backlinks: ReadonlyArray<{
    readonly fromDocId: string;
    readonly fromTitle: string;
    readonly fromRelPath: string;
    readonly lineNo: number;
  }>;
}

export interface VaultBrokenLinkDto {
  readonly linkId: string;
  readonly docId: string;
  readonly docTitle: string;
  readonly docRelPath: string;
  readonly lineNo: number;
  readonly targetRaw: string;
  readonly resolution: "missing" | "ambiguous";
  readonly candidates: readonly string[];
}

export interface VaultImportBatchDto {
  readonly batchId: string;
  readonly sourceKind: string;
  readonly sourceLabel: string;
  readonly files: readonly string[];
  readonly docIds: readonly string[];
  readonly status: "committed" | "rolled_back";
  readonly createdBy: string;
  readonly createdAt: string;
  readonly rolledBackAt: string | null;
  readonly rollbackReason: string | null;
}

export interface SearchHitDto {
  readonly source: "memory" | "vault" | "corpus" | "live_session";
  readonly authoritative: boolean;
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly scopeLabel: string;
  readonly aiVisible: boolean;
  readonly score: number;
  readonly provenanceKind: string;
}

export interface SearchResponseDto {
  readonly query: string;
  readonly total: number;
  readonly hits: readonly SearchHitDto[];
  readonly countsBySource: {
    readonly memory: number;
    readonly vault: number;
    readonly corpus: number;
    readonly liveSession: number;
  };
}

export interface ProvenanceRefDto {
  readonly kind: string;
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly timestamp?: string | null;
}

export interface ProvenanceEdgeDto {
  readonly rel: string;
  readonly direction: "upstream" | "downstream" | "related";
  readonly node: ProvenanceRefDto;
}

export interface ProvenanceGraphDto {
  readonly root: ProvenanceRefDto;
  readonly hop1: readonly ProvenanceEdgeDto[];
  readonly hop2: readonly ProvenanceEdgeDto[];
}

export interface PreflightCheckDto {
  readonly passed: boolean;
  readonly structureOk: boolean;
  readonly sizeOk: boolean;
  readonly conflictCount: number;
  readonly conflictSummary: string | null;
  readonly replayTotalCases: number;
  readonly replayPassedCases: number;
  readonly replayFailedTitles: readonly string[];
  readonly coldStart: boolean;
  readonly blockingReason: string | null;
}

export interface HumanStoryCardDto {
  readonly headline: string;
  readonly originStory: string;
  readonly proposedTitle: string;
  readonly proposedBody: string;
  readonly impactSummary: string;
  readonly safetyBadge: string;
  readonly coldStartNote: string | null;
  readonly provenanceKind: "memory" | "function" | "vault_doc";
  readonly provenanceId: string;
}

export interface DecisionProposalDto {
  readonly proposalId: string;
  readonly scopeId: string;
  readonly kind: "rule" | "lesson" | "procedure" | "preference";
  readonly title: string;
  readonly body: string;
  readonly status: "proposed" | "admitted" | "rejected" | "published" | "withdrawn";
  readonly readyState: "brewing" | "ready" | "decided" | "archived";
  readonly coldStart: boolean;
  readonly preflight: PreflightCheckDto | null;
  readonly storyCard: HumanStoryCardDto;
  readonly editCount: number;
  readonly adoptedEditId: string | null;
  readonly publishedEntryId: string | null;
  readonly proposedBy: string;
  readonly proposedAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
}

export interface HumanSignalDto {
  readonly signalId: string;
  readonly kind: "edit_diff" | "reject_reason" | "snooze" | "case_tag" | "outcome_ack";
  readonly targetKind: string;
  readonly targetId: string;
  readonly actor: string;
  readonly summary: string;
  readonly distilledStatus: "pending" | "distilled" | "skipped";
  readonly distilledCaseId: string | null;
  readonly createdAt: string;
}

export interface EvolutionMetricsDto {
  readonly readyCount: number;
  readonly brewingCount: number;
  readonly adoptedTotal: number;
  readonly editAdoptedTotal: number;
  readonly rejectedTotal: number;
  readonly signalsDistilled: number;
  readonly activeCases: number;
}

export interface EvolutionInboxDto {
  readonly ready: readonly DecisionProposalDto[];
  readonly brewing: readonly DecisionProposalDto[];
  readonly metrics: EvolutionMetricsDto;
  readonly recentSignals: readonly HumanSignalDto[];
}

export interface AiTaskDto {
  readonly taskId: string;
  readonly kind: string;
  readonly scope: string;
  readonly status: "queued" | "running" | "parked" | "done" | "failed" | "expired";
  readonly estimateUnits: number;
  readonly actualUnits: number | null;
  readonly deciderId: string | null;
  readonly targetRef: string | null;
  readonly parkReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ExecutorDto {
  readonly executorId: string;
  readonly kind: "cli_codex" | "cli_kimi" | "cli_claude" | "cli_custom" | "channel_webhook";
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwdPolicy: "project_root" | "explicit" | "readonly";
  readonly capabilityTier: "local" | "remote" | "restricted";
  readonly enabled: boolean;
  readonly lastProbeStatus: "unknown" | "ready" | "unavailable";
  readonly lastProbeAt: string | null;
  readonly lastProbeDetail: string;
  readonly config: Record<string, unknown>;
}

export interface PolicyDto {
  readonly policyId: string;
  readonly subjectKind: "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";
  readonly subjectId: string;
  readonly capability: string;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly effect: "allow" | "deny";
  readonly grantedBy: string | null;
  readonly grantedAt: string;
  readonly revokedAt: string | null;
  readonly reason: string | null;
}

export interface AuditRowDto {
  readonly auditId: string;
  readonly ts: string;
  readonly actorKind: string;
  readonly actorId: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly decision: "allow" | "deny";
  readonly reason: string;
}

export interface AiBudgetDto {
  readonly scope: string;
  readonly limitUnits: number;
  readonly updatedAt: string;
}

export interface DeciderDto {
  readonly deciderId: string;
  readonly kind: string;
  readonly tierTag: string;
  readonly targetKind: "model" | "impl";
  readonly targetRef: string;
  readonly enabled: boolean;
}

export interface BackupManifestDto {
  readonly backupId: string;
  readonly backupDir: string;
  readonly createdAt: string;
  readonly files: ReadonlyArray<{
    readonly name: string;
    readonly sizeBytes: number;
    readonly sha256: string;
  }>;
}

export interface SettingsOverviewDto {
  readonly prefs: {
    readonly quietMode: boolean;
    readonly autoAnswerQuestions: boolean;
    readonly themeMode: "auto" | "light" | "dark";
  };
  readonly budgets: readonly AiBudgetDto[];
  readonly deciders: readonly DeciderDto[];
  readonly executors: readonly ExecutorDto[];
  readonly policies: readonly PolicyDto[];
  readonly audits: readonly AuditRowDto[];
  readonly backups: readonly BackupManifestDto[];
}

export type FetchResult<T> =
  | { readonly ok: true; readonly data: T; readonly durationMs: number; readonly ts: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

export async function fetchSuperfish<T>(
  path: string,
  init?: RequestInit,
): Promise<FetchResult<T>> {
  try {
    const res = await fetch(`/superfish/api${path}`, {
      ...init,
      cache: "no-store",
      headers: {
        accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    let parsed: ApiEnvelope<T>;
    try {
      parsed = JSON.parse(text) as ApiEnvelope<T>;
    } catch {
      return {
        ok: false,
        code: `HTTP_${res.status}`,
        message: `非 JSON 响应 (HTTP ${res.status})`,
      };
    }
    if (!res.ok || !parsed.ok || parsed.data === null) {
      return {
        ok: false,
        code: parsed.error?.code ?? `HTTP_${res.status}`,
        message: parsed.error?.message ?? `请求失败 (HTTP ${res.status})`,
      };
    }
    return {
      ok: true,
      data: parsed.data,
      durationMs: parsed.meta?.durationMs ?? 0,
      ts: parsed.meta?.ts ?? "",
    };
  } catch (err) {
    return {
      ok: false,
      code: "NETWORK_UNREACHABLE",
      message: err instanceof Error ? err.message : "无法连接到 SuperFish 宿主接口",
    };
  }
}
