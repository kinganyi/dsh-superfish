/**
 * SqliteStorage: concrete Layer 1 implementation of `domain/StoragePort`.
 * Manages the 3 physically separated SQLite databases (`control.sqlite`, `memory.sqlite`,
 * `corpus.sqlite`), exclusive `DirLock`, migration verification, and VersionedFileStore.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  canonicalJson,
  computeEventHash,
  EVENT_SCHEMA,
  GENESIS_HASH,
  redactSecrets,
  type StoredEventRow,
} from "../domain/events-hashchain.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import type {
  AppendAuditParams,
  AppendEventParams,
  AssignProjectRoleInput,
  CreateGoalProposalInput,
  CreateProjectInput,
  PostRoomMessageInput,
  StoragePort,
  UpsertSessionInput,
} from "../domain/storage-port.ts";
import type {
  DeleteProjectResult,
  DocRecordView,
  PresenceView,
  ProjectDetailView,
  ProjectSummaryView,
  RoomMessageDeliveryStatus,
  RoomMessageView,
  RoomView,
  SessionView,
  TimelineLinkView,
  UpdateProjectInput,
} from "../domain/projects.ts";
import type {
  GoalProposalStatus,
  GoalProposalView,
  ProjectMembershipView,
  RoomSteeringHopStats,
} from "../domain/project-governance.ts";
import type { TimelineMeasure } from "../domain/timeline.ts";
import type { DbMigrationHealth, OverviewSummary } from "../domain/types.ts";
import { DirLock } from "./dir-lock.ts";
import { M1GovernanceStore } from "./m1-governance-store.ts";
import { M1ProjectsStore } from "./m1-projects-store.ts";
import { M2BotsFunctionsStore } from "./m2-bots-functions-store.ts";
import { M3MemoryVaultStore } from "./m3-memory-vault-store.ts";
import { M4DecisionEvolutionStore } from "./m4-decision-evolution-store.ts";
import { M5AttentionStore } from "./m5-attention-store.ts";
import { M5ExecutorsPolicyStore } from "./m5-executors-policy-store.ts";
import { ensureMigrations, hasPendingMigrations, verifyMigrations } from "./migrator.ts";
import { inImmediateTx, openSqlite, type SqlDatabase } from "./sqlite-engine.ts";
import { VersionedFileStore } from "./versioned-file-store.ts";

export interface OpenStorageOptions {
  readonly dataDir: string;
  readonly lock?: boolean;
}

export class SqliteStorage implements StoragePort {
  readonly dataDir: string;
  readonly controlDb: SqlDatabase;
  readonly memoryDb: SqlDatabase;
  readonly corpusDb: SqlDatabase;
  readonly files: VersionedFileStore;
  private readonly m1: M1ProjectsStore;
  private readonly m1Gov: M1GovernanceStore;
  private readonly m2: M2BotsFunctionsStore;
  private readonly m3: M3MemoryVaultStore;
  private readonly m4: M4DecisionEvolutionStore;
  private readonly m5: M5ExecutorsPolicyStore;
  private readonly m5Attention: M5AttentionStore;
  private readonly dirLock: DirLock | null;
  private closed = false;

  private constructor(
    dataDir: string,
    controlDb: SqlDatabase,
    memoryDb: SqlDatabase,
    corpusDb: SqlDatabase,
    dirLock: DirLock | null,
  ) {
    this.dataDir = dataDir;
    this.controlDb = controlDb;
    this.memoryDb = memoryDb;
    this.corpusDb = corpusDb;
    this.files = new VersionedFileStore(dataDir);
    this.m1 = new M1ProjectsStore(controlDb, this.files);
    this.m1Gov = new M1GovernanceStore(controlDb, this.m1);
    this.m2 = new M2BotsFunctionsStore(controlDb, this.files);
    this.m3 = new M3MemoryVaultStore({ controlDb, memoryDb, corpusDb, files: this.files });
    this.m4 = new M4DecisionEvolutionStore({ controlDb, memoryDb, corpusDb, m3: this.m3 });
    this.m5 = new M5ExecutorsPolicyStore({ controlDb, memoryDb, corpusDb, dataDir });
    this.m5Attention = new M5AttentionStore(controlDb);
    this.dirLock = dirLock;
  }

  static open(options: OpenStorageOptions): SqliteStorage {
    const dataDir = resolve(options.dataDir);
    mkdirSync(dataDir, { recursive: true });
    const dirLock = options.lock === false ? null : DirLock.acquire(dataDir);

    let controlDb: SqlDatabase | null = null;
    let memoryDb: SqlDatabase | null = null;
    let corpusDb: SqlDatabase | null = null;
    try {
      controlDb = openSqlite(join(dataDir, "control.sqlite"));
      ensureMigrations(controlDb, "control");

      memoryDb = openSqlite(join(dataDir, "memory.sqlite"));
      ensureMigrations(memoryDb, "memory");

      const corpusPath = join(dataDir, "corpus.sqlite");
      if (existsSync(corpusPath)) {
        const probeCorpus = openSqlite(corpusPath, { readOnly: true });
        let needsMigrate = false;
        try {
          needsMigrate = hasPendingMigrations(probeCorpus, "corpus");
        } catch {
          needsMigrate = true;
        }
        if (needsMigrate) {
          probeCorpus.close();
          const rwCorpus = openSqlite(corpusPath);
          try {
            ensureMigrations(rwCorpus, "corpus");
          } finally {
            rwCorpus.close();
          }
          corpusDb = openSqlite(corpusPath, { readOnly: true });
        } else {
          corpusDb = probeCorpus;
        }
      } else {
        const rwCorpus = openSqlite(corpusPath);
        try {
          ensureMigrations(rwCorpus, "corpus");
        } finally {
          rwCorpus.close();
        }
        corpusDb = openSqlite(corpusPath, { readOnly: true });
      }

      return new SqliteStorage(dataDir, controlDb, memoryDb, corpusDb, dirLock);
    } catch (err) {
      try { controlDb?.close(); } catch { /* ignore */ }
      try { memoryDb?.close(); } catch { /* ignore */ }
      try { corpusDb?.close(); } catch { /* ignore */ }
      dirLock?.release();
      throw err;
    }
  }

  private count(db: SqlDatabase, sql: string, ...params: unknown[]): number {
    const row = db.prepare(sql).get(...params);
    return Number(row?.n ?? 0);
  }

  getMigrationHealth(): {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  } {
    return {
      control: verifyMigrations(this.controlDb, "control"),
      memory: verifyMigrations(this.memoryDb, "memory"),
      corpus: verifyMigrations(this.corpusDb, "corpus", { readOnly: true }),
    };
  }

  getOverviewCounts(): OverviewSummary {
    const editionRow = this.controlDb
      .prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'")
      .get();
    const flagshipRow = this.controlDb
      .prepare("SELECT bot_id, name FROM sf_bots WHERE is_flagship = 1 AND status = 'active' LIMIT 1")
      .get();

    const readyApprovals = this.count(
      this.controlDb,
      "SELECT count(*) AS n FROM sf_approvals WHERE ready_state = 'ready' AND status = 'pending'",
    );
    const readyAdmissions = this.count(
      this.memoryDb,
      "SELECT count(*) AS n FROM mem_admissions WHERE ready_state = 'ready' AND status = 'proposed'",
    );
    const brewingApprovals = this.count(
      this.controlDb,
      "SELECT count(*) AS n FROM sf_approvals WHERE ready_state = 'brewing' AND status = 'pending'",
    );
    const brewingAdmissions = this.count(
      this.memoryDb,
      "SELECT count(*) AS n FROM mem_admissions WHERE ready_state = 'brewing' AND status = 'proposed'",
    );

    return {
      schemaEdition: String(editionRow?.value ?? "v2.1-unified"),
      dataDir: this.dataDir,
      flagshipBot: flagshipRow
        ? { botId: String(flagshipRow.bot_id), name: String(flagshipRow.name) }
        : null,
      counts: {
        projects: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_projects WHERE status <> 'archived'"),
        streams: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_streams"),
        docs: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_docs WHERE status = 'active'"),
        bots: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_bots WHERE status <> 'retired'"),
        functions: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_functions WHERE status <> 'retired'"),
        functionSteps: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_function_steps"),
        functionCases: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_function_cases WHERE status = 'active'"),
        sessions: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_sessions"),
        activeSessions: this.count(
          this.controlDb,
          "SELECT count(*) AS n FROM sf_sessions WHERE status IN ('opening', 'active', 'idle')",
        ),
        events: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_events"),
        audits: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_audit"),
        memories: this.count(this.memoryDb, "SELECT count(*) AS n FROM mem_entries WHERE status = 'active'"),
        vaultDocs: this.count(this.memoryDb, "SELECT count(*) AS n FROM vault_doc"),
        vaultBrokenLinks: this.count(
          this.memoryDb,
          "SELECT count(*) AS n FROM vault_link WHERE resolution IN ('missing', 'ambiguous')",
        ),
        readyDecisions: readyApprovals + readyAdmissions,
        brewingDecisions: brewingApprovals + brewingAdmissions,
        executors: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_executors WHERE enabled = 1"),
      },
    };
  }

  getMemoryHashVectors(): { readonly contentVector?: string; readonly bodyVector?: string } {
    const c = this.memoryDb.prepare("SELECT value FROM mem_meta WHERE key = 'content_hash_vector'").get();
    const b = this.memoryDb.prepare("SELECT value FROM mem_meta WHERE key = 'body_hash_vector'").get();
    return {
      contentVector: c ? String(c.value) : undefined,
      bodyVector: b ? String(b.value) : undefined,
    };
  }

  *iterateAllEvents(): Iterable<StoredEventRow> {
    const stmt = this.controlDb.prepare(
      `SELECT seq, event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject
       FROM sf_events ORDER BY seq ASC`,
    );
    for (const row of stmt.iterate()) {
      yield {
        seq: Number(row.seq),
        event_id: String(row.event_id),
        ts: String(row.ts),
        type: String(row.type),
        payload: String(row.payload),
        cause_event_id: row.cause_event_id === null || row.cause_event_id === undefined ? null : String(row.cause_event_id),
        refs: String(row.refs),
        schema: String(row.schema),
        trace: String(row.trace),
        prev_hash: String(row.prev_hash),
        hash: String(row.hash),
        actor: String(row.actor),
        subject: String(row.subject),
      };
    }
  }

  hasEtlReceipt(): boolean {
    return existsSync(join(this.dataDir, "etl-receipt.json"));
  }

  runControlTx<T>(fn: () => T): T {
    return inImmediateTx(this.controlDb, fn);
  }

  runMemoryTx<T>(fn: () => T): T {
    return inImmediateTx(this.memoryDb, fn);
  }

  appendEvent(params: AppendEventParams): { readonly seq: number; readonly eventId: string; readonly hash: string } {
    if (!params.refs || params.refs.length === 0) {
      throw new Error("appendEvent: refs must contain at least 1 reference");
    }
    return inImmediateTx(this.controlDb, () => {
      const last = this.controlDb
        .prepare("SELECT hash FROM sf_events ORDER BY seq DESC LIMIT 1")
        .get();
      const prevHash = last ? String(last.hash) : GENESIS_HASH;
      const eventId = nextId("event");
      const ts = nowIso();
      const sanitizedPayload = redactSecrets(params.payload);
      const sanitizedTrace = redactSecrets({ trace_id: params.traceId });
      const sanitizedRefs = redactSecrets(params.refs);

      const payloadJson = canonicalJson(sanitizedPayload);
      const traceJson = canonicalJson(sanitizedTrace);
      const refsJson = canonicalJson(sanitizedRefs);
      const actorJson = canonicalJson(params.actor);
      const subjectJson = canonicalJson(params.subject);

      const hash = computeEventHash({
        event_id: eventId,
        ts,
        type: params.type,
        actor: JSON.parse(actorJson),
        subject: JSON.parse(subjectJson),
        payload: JSON.parse(payloadJson),
        cause_event_id: params.causeEventId ?? null,
        refs: JSON.parse(refsJson),
        schema: EVENT_SCHEMA,
        trace: JSON.parse(traceJson),
        prev_hash: prevHash,
      });

      const res = this.controlDb
        .prepare(
          `INSERT INTO sf_events (event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          ts,
          params.type,
          payloadJson,
          params.causeEventId ?? null,
          refsJson,
          EVENT_SCHEMA,
          traceJson,
          prevHash,
          hash,
          actorJson,
          subjectJson,
        );

      const seq = Number(res.lastInsertRowid);
      const refStmt = this.controlDb.prepare(
        "INSERT OR IGNORE INTO sf_event_refs (event_seq, ref_kind, ref_id) VALUES (?, ?, ?)",
      );
      for (const ref of sanitizedRefs) {
        refStmt.run(seq, ref.kind, ref.id);
      }
      return { seq, eventId, hash };
    });
  }

  appendAudit(params: AppendAuditParams): { readonly auditId: string } {
    const auditId = nextId("audit");
    const recordedBy = params.recordedBy && params.recordedBy.trim().length > 0 ? params.recordedBy.trim() : "dsh-superfish";
    this.controlDb
      .prepare(
        `INSERT INTO sf_audit
         (audit_id, ts, actor_kind, actor_id, action, target_kind, target_id, decision, reason, trace_id, event_id,
          on_behalf_of, recorded_by, delegation_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        auditId,
        nowIso(),
        params.actorKind,
        params.actorId,
        params.action,
        params.targetKind,
        params.targetId,
        params.decision,
        params.reason,
        params.traceId,
        params.eventId ?? null,
        params.onBehalfOf ?? null,
        recordedBy,
        params.delegationRef ?? null,
      );
    return { auditId };
  }

  getSetting(key: string): Record<string, unknown> | null {
    const row = this.controlDb
      .prepare("SELECT value_json FROM sf_settings_kv WHERE key = ?")
      .get(key);
    if (!row) return null;
    return JSON.parse(String(row.value_json)) as Record<string, unknown>;
  }

  setSetting(key: string, value: Record<string, unknown>, updatedBy: string): void {
    this.controlDb
      .prepare(
        `INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .run(key, JSON.stringify(value), nowIso(), updatedBy);
  }

  // ── M1 delegates ──────────────────────────────────────────────────────────
  getFlagshipBot() { return this.m1.getFlagshipBot(); }
  listBotsBrief() { return this.m1.listBotsBrief(); }
  listProjects(): readonly ProjectSummaryView[] { return this.m1.listProjects(); }
  getProjectDetail(projectKey: string): ProjectDetailView | null { return this.m1.getProjectDetail(projectKey); }
  createProject(input: CreateProjectInput): ProjectSummaryView { return this.m1.createProject(input); }
  updateProject(projectKey: string, patch: UpdateProjectInput): ProjectSummaryView | null { return this.m1.updateProject(projectKey, patch); }
  deleteProject(projectKey: string): DeleteProjectResult | null { return this.m1.deleteProject(projectKey); }
  bindProjectRoot(projectKey: string, rootPath: string | null): ProjectSummaryView | null { return this.m1.bindProjectRoot(projectKey, rootPath); }
  listProjectRoots(projectId: string) { return this.m1.listProjectRoots(projectId); }
  addProjectRoot(params: Parameters<M1ProjectsStore["addProjectRoot"]>[0]) { return this.m1.addProjectRoot(params); }
  removeProjectRoot(projectKey: string, rootId: string) { return this.m1.removeProjectRoot(projectKey, rootId); }
  createStream(params: Parameters<M1ProjectsStore["createStream"]>[0]) { return this.m1.createStream(params); }
  updateStreamLeader(projectKey: string, streamId: string, leaderBotId: string | null, leaderSessionUid?: string | null) {
    return this.m1.updateStreamLeader(projectKey, streamId, leaderBotId, leaderSessionUid);
  }
  setProjectGovernance(projectKey: string, patch: Parameters<M1ProjectsStore["setProjectGovernance"]>[1]) {
    return this.m1.setProjectGovernance(projectKey, patch);
  }
  listKeyResults(projectId: string) { return this.m1.listKeyResults(projectId); }
  upsertKeyResult(params: Parameters<M1ProjectsStore["upsertKeyResult"]>[0]) { return this.m1.upsertKeyResult(params); }
  deleteKeyResult(krId: string) { return this.m1.deleteKeyResult(krId); }
  ensureSteeringRoom(projectId: string, actorId: string) { return this.m1.ensureSteeringRoom(projectId, actorId); }
  createQuestionTicket(params: Parameters<M1ProjectsStore["createQuestionTicket"]>[0]) { return this.m1.createQuestionTicket(params); }
  listQuestionTickets(filter?: Parameters<M1ProjectsStore["listQuestionTickets"]>[0]) { return this.m1.listQuestionTickets(filter); }
  getQuestionTicket(ticketId: string) { return this.m1.getQuestionTicket(ticketId); }
  escalateQuestionTicket(params: Parameters<M1ProjectsStore["escalateQuestionTicket"]>[0]) { return this.m1.escalateQuestionTicket(params); }
  resolveQuestionTicket(params: Parameters<M1ProjectsStore["resolveQuestionTicket"]>[0]) { return this.m1.resolveQuestionTicket(params); }
  patrolProject(projectKey: string) { return this.m1.patrolProject(projectKey); }
  saveProjectGoal(projectKey: string, title: string, content: string, author: string): DocRecordView | null { return this.m1.saveProjectGoal(projectKey, title, content, author); }
  readDocContent(docId: string): { readonly doc: DocRecordView; readonly content: string } | null { return this.m1.readDocContent(docId); }
  updateStreamWeight(projectKey: string, streamId: string, weight: number, updatedBy: string): boolean { return this.m1.updateStreamWeight(projectKey, streamId, weight, updatedBy); }

  upsertSession(input: UpsertSessionInput): SessionView { return this.m1.upsertSession(input); }
  getSessionByUid(sessionUid: string): SessionView | null { return this.m1.getSessionByUid(sessionUid); }
  getSessionByHostId(host: string, hostSessionId: string): SessionView | null { return this.m1.getSessionByHostId(host, hostSessionId); }
  getHostSessionIdByUid(sessionUid: string): string | null { return this.m1.getHostSessionIdByUid(sessionUid); }
  listSessions(filter?: { readonly projectId?: string | null; readonly unassignedOnly?: boolean }): readonly SessionView[] { return this.m1.listSessions(filter); }
  listSessionsByBot(botId: string): readonly SessionView[] { return this.m1.listSessionsByBot(botId); }
  claimSessionToProject(sessionUid: string, projectId: string, streamId?: string | null): SessionView | null { return this.m1.claimSessionToProject(sessionUid, projectId, streamId); }
  unclaimSessionFromProject(sessionUid: string): SessionView | null { return this.m1.unclaimSessionFromProject(sessionUid); }
  switchSessionBot(sessionUid: string, botId: string): SessionView | null { return this.m1.switchSessionBot(sessionUid, botId); }
  upsertTimelineLink(params: {
    readonly dshSessionId: string;
    readonly dshTreeId: string;
    readonly treeTitle: string;
    readonly treeCreatedAt?: string | null;
    readonly treeUpdatedAt?: string | null;
    readonly metrics: TimelineMeasure;
  }): TimelineLinkView { return this.m1.upsertTimelineLink(params); }

  upsertPresence(params: {
    readonly sessionUid: string;
    readonly writeScopes?: readonly string[];
    readonly activeFiles?: readonly string[];
    readonly status?: "active" | "idle" | "ended";
  }): PresenceView | null { return this.m1.upsertPresence(params); }
  getPresenceBySession(sessionUid: string): PresenceView | null { return this.m1.getPresenceBySession(sessionUid); }
  listPresence(projectId?: string | null): readonly PresenceView[] { return this.m1.listPresence(projectId); }

  createRoom(projectId: string | null, name: string, topic: string, createdBy: string): RoomView { return this.m1.createRoom(projectId, name, topic, createdBy); }
  getRoomById(roomId: string): RoomView | null { return this.m1.getRoomById(roomId); }
  listRooms(projectId?: string | null): readonly RoomView[] { return this.m1.listRooms(projectId); }
  postRoomMessage(input: PostRoomMessageInput): RoomMessageView | null { return this.m1.postRoomMessage(input); }
  listRoomMessages(
    roomId: string,
    limit?: number,
    options?: { readonly threadId?: string | null },
  ): readonly RoomMessageView[] {
    return this.m1.listRoomMessages(roomId, limit, options);
  }
  getRoomSteeringHopStats(
    roomId: string,
    threadId?: string | null,
    beforeMessageId?: string | null,
  ): RoomSteeringHopStats {
    return this.m1.getRoomSteeringHopStats(roomId, threadId, beforeMessageId);
  }
  getRoomMessage(messageId: string): RoomMessageView | null { return this.m1Gov.getRoomMessage(messageId); }
  updateRoomMessageDelivery(
    messageId: string,
    deliveryStatus: RoomMessageDeliveryStatus,
    deliveryDetail: Record<string, unknown>,
  ): RoomMessageView | null {
    return this.m1Gov.updateRoomMessageDelivery(messageId, deliveryStatus, deliveryDetail);
  }

  // ── M1 Governance delegates ───────────────────────────────────────────────
  listProjectMemberships(
    projectKeyOrId: string,
    options?: { readonly includeInactive?: boolean },
  ): readonly ProjectMembershipView[] {
    return this.m1Gov.listProjectMemberships(projectKeyOrId, options);
  }
  getProjectMembership(membershipId: string): ProjectMembershipView | null {
    return this.m1Gov.getProjectMembership(membershipId);
  }
  findMembershipsBySessionUid(sessionUid: string): readonly ProjectMembershipView[] {
    return this.m1Gov.findMembershipsBySessionUid(sessionUid);
  }
  assignProjectRole(params: AssignProjectRoleInput): ProjectMembershipView | null {
    return this.m1Gov.assignProjectRole(params);
  }
  bindMembershipSession(membershipId: string, sessionUid: string | null): ProjectMembershipView | null {
    return this.m1Gov.bindMembershipSession(membershipId, sessionUid);
  }
  removeProjectMembership(projectKeyOrId: string, membershipId: string): boolean {
    return this.m1Gov.removeProjectMembership(projectKeyOrId, membershipId);
  }
  listGoalProposals(projectKeyOrId: string, status?: GoalProposalStatus): readonly GoalProposalView[] {
    return this.m1Gov.listGoalProposals(projectKeyOrId, status);
  }
  getGoalProposal(proposalId: string): GoalProposalView | null {
    return this.m1Gov.getGoalProposal(proposalId);
  }
  createGoalProposal(params: CreateGoalProposalInput): GoalProposalView | null {
    return this.m1Gov.createGoalProposal(params);
  }
  settleGoalProposal(
    proposalId: string,
    decision: "approved" | "rejected",
    actorId: string,
    note?: string,
  ): { readonly proposal: GoalProposalView; readonly appliedDoc: DocRecordView | null } | null {
    return this.m1Gov.settleGoalProposal(proposalId, decision, actorId, note);
  }

  // ── M2 delegates ──────────────────────────────────────────────────────────
  listBots() { return this.m2.listBots(); }
  getBotDetail(botId: string) { return this.m2.getBotDetail(botId); }
  createBot(input: Parameters<M2BotsFunctionsStore["createBot"]>[0], actorId: string) { return this.m2.createBot(input, actorId); }
  updateBotVersion(botId: string, input: Parameters<M2BotsFunctionsStore["updateBotVersion"]>[1], actorId: string) { return this.m2.updateBotVersion(botId, input, actorId); }
  freezeBotAvoid(botId: string, actorId: string) { return this.m2.freezeBotAvoid(botId, actorId); }
  setFlagshipBot(botId: string) { return this.m2.setFlagshipBot(botId); }
  acquireBotWriter(botId: string, sessionUid: string, ttlMs?: number) { return this.m2.acquireBotWriter(botId, sessionUid, ttlMs); }
  transferBotWriter(botId: string, fromSessionUid: string, toSessionUid: string, reason: string, ttlMs?: number) { return this.m2.transferBotWriter(botId, fromSessionUid, toSessionUid, reason, ttlMs); }
  takeoverBotWriter(botId: string, toSessionUid: string, reason: string, force?: boolean, ttlMs?: number) { return this.m2.takeoverBotWriter(botId, toSessionUid, reason, force, ttlMs); }
  mountBotFunction(botId: string, functionId: string, note: string, actorId: string) { return this.m2.mountBotFunction(botId, functionId, note, actorId); }
  unmountBotFunction(botId: string, functionId: string, actorId: string) { return this.m2.unmountBotFunction(botId, functionId, actorId); }
  listFunctions(filter?: Parameters<M2BotsFunctionsStore["listFunctions"]>[0]) { return this.m2.listFunctions(filter); }
  getFunctionDetail(functionIdOrSlug: string) { return this.m2.getFunctionDetail(functionIdOrSlug); }
  listPublishedFunctionsDetailed() { return this.m2.listPublishedFunctionsDetailed(); }
  createFunction(input: Parameters<M2BotsFunctionsStore["createFunction"]>[0], actorId: string) { return this.m2.createFunction(input, actorId); }
  importFunctionPackage(pkg: Parameters<M2BotsFunctionsStore["importFunctionPackage"]>[0], actorId: string, publishImmediately?: boolean) { return this.m2.importFunctionPackage(pkg, actorId, publishImmediately); }
  setFunctionStatus(functionId: string, status: Parameters<M2BotsFunctionsStore["setFunctionStatus"]>[1], actorId: string, reason?: string) { return this.m2.setFunctionStatus(functionId, status, actorId, reason); }
  recordFunctionOutcome(functionId: string, success: boolean, note: string, actor: string) { return this.m2.recordFunctionOutcome(functionId, success, note, actor); }
  addFunctionCase(functionId: string, input: Parameters<M2BotsFunctionsStore["addFunctionCase"]>[1], actorId: string) { return this.m2.addFunctionCase(functionId, input, actorId); }

  // ── M3 delegates ──────────────────────────────────────────────────────────
  writeMemory(input: Parameters<M3MemoryVaultStore["writeMemory"]>[0]) { return this.m3.writeMemory(input); }
  getMemoryDetail(entryId: string) { return this.m3.getMemoryDetail(entryId); }
  listMemories(filter?: Parameters<M3MemoryVaultStore["listMemories"]>[0]) { return this.m3.listMemories(filter); }
  listBotSharedMemories(botId: string, limit?: number) { return this.m3.listBotSharedMemories(botId, limit); }
  setMemoryAiVisible(entryId: string, aiVisible: boolean) { return this.m3.setMemoryAiVisible(entryId, aiVisible); }
  searchFederated(params: Parameters<M3MemoryVaultStore["searchFederated"]>[0]) { return this.m3.searchFederated(params); }
  resolveProvenance2Hop(kind: Parameters<M3MemoryVaultStore["resolveProvenance2Hop"]>[0], id: string) { return this.m3.resolveProvenance2Hop(kind, id); }
  listVaultDocs(filter?: Parameters<M3MemoryVaultStore["listVaultDocs"]>[0]) { return this.m3.listVaultDocs(filter); }
  getVaultDocDetail(docId: string) { return this.m3.getVaultDocDetail(docId); }
  setVaultDocAiVisible(docId: string, aiVisible: boolean) { return this.m3.setVaultDocAiVisible(docId, aiVisible); }
  listVaultBrokenLinks() { return this.m3.listVaultBrokenLinks(); }
  ingestVaultBatch(params: Parameters<M3MemoryVaultStore["ingestVaultBatch"]>[0]) { return this.m3.ingestVaultBatch(params); }
  listVaultImportBatches() { return this.m3.listVaultImportBatches(); }
  rollbackVaultImportBatch(batchId: string, reason: string) { return this.m3.rollbackVaultImportBatch(batchId, reason); }
  assembleInjectContext(params: Parameters<M3MemoryVaultStore["assembleInjectContext"]>[0]) { return this.m3.assembleInjectContext(params); }
  evaluatePushCandidates(params: Parameters<M3MemoryVaultStore["evaluatePushCandidates"]>[0]) { return this.m3.evaluatePushCandidates(params); }

  // ── M4 delegates ──────────────────────────────────────────────────────────
  createProposal(input: Parameters<M4DecisionEvolutionStore["createProposal"]>[0]) { return this.m4.createProposal(input); }
  runPreflightForProposal(proposalId: string) { return this.m4.runPreflightForProposal(proposalId); }
  getProposal(proposalId: string) { return this.m4.getProposal(proposalId); }
  getEvolutionInbox() { return this.m4.getEvolutionInbox(); }
  adoptProposal(params: Parameters<M4DecisionEvolutionStore["adoptProposal"]>[0]) { return this.m4.adoptProposal(params); }
  rejectProposal(params: Parameters<M4DecisionEvolutionStore["rejectProposal"]>[0]) { return this.m4.rejectProposal(params); }
  snoozeProposal(params: Parameters<M4DecisionEvolutionStore["snoozeProposal"]>[0]) { return this.m4.snoozeProposal(params); }
  recordConversationCaseTag(params: Parameters<M4DecisionEvolutionStore["recordConversationCaseTag"]>[0]) { return this.m4.recordConversationCaseTag(params); }
  enqueueAiTask(params: Parameters<M4DecisionEvolutionStore["enqueueAiTask"]>[0]) { return this.m4.enqueueAiTask(params); }
  listAiTasks(limit?: number) { return this.m4.listAiTasks(limit); }
  leaseNextAiTask(options?: Parameters<M4DecisionEvolutionStore["leaseNextAiTask"]>[0]) {
    return this.m4.leaseNextAiTask(options);
  }
  completeAiTask(taskId: string, actualUnits: number, result: Record<string, unknown>) { return this.m4.completeAiTask(taskId, actualUnits, result); }
  parkAiTask(taskId: string, reasonCode: string, detail: Record<string, unknown>) { return this.m4.parkAiTask(taskId, reasonCode, detail); }
  recordUnmountFeedbackSignal(botId: string, functionId: string, actorId: string) { return this.m4.recordUnmountFeedbackSignal(botId, functionId, actorId); }
  listPendingHighRiskApprovals() { return this.m4.listPendingHighRiskApprovals(); }
  decideHighRiskApproval(params: Parameters<M4DecisionEvolutionStore["decideHighRiskApproval"]>[0]) { return this.m4.decideHighRiskApproval(params); }
  getAnalysisOverview() { return this.m4.getAnalysisOverview(); }
  pullNextAnalysisBatch(params: Parameters<M4DecisionEvolutionStore["pullNextAnalysisBatch"]>[0]) { return this.m4.pullNextAnalysisBatch(params); }
  reportAnalysisBatch(params: Parameters<M4DecisionEvolutionStore["reportAnalysisBatch"]>[0]) { return this.m4.reportAnalysisBatch(params); }
  updateAnalysisBatchProgress(batchId: string, patch: Parameters<M4DecisionEvolutionStore["updateAnalysisBatchProgress"]>[1]) {
    return this.m4.updateAnalysisBatchProgress(batchId, patch);
  }
  failAnalysisBatch(
    batchId: string,
    errorMessage: string,
    processedCount?: number,
    phase?: "failed" | "aborted",
  ) {
    return this.m4.failAnalysisBatch(batchId, errorMessage, processedCount, phase);
  }
  reapStaleAnalysisBatches(activeBatchIds: ReadonlySet<string>, staleMs?: number) {
    return this.m4.reapStaleAnalysisBatches(activeBatchIds, staleMs);
  }

  // ── M5 delegates ──────────────────────────────────────────────────────────
  listExecutors() { return this.m5.listExecutors(); }
  getExecutor(executorId: string) { return this.m5.getExecutor(executorId); }
  upsertExecutor(input: Parameters<M5ExecutorsPolicyStore["upsertExecutor"]>[0]) { return this.m5.upsertExecutor(input); }
  updateExecutorProbe(executorId: string, status: Parameters<M5ExecutorsPolicyStore["updateExecutorProbe"]>[1], detail: string) {
    return this.m5.updateExecutorProbe(executorId, status, detail);
  }
  deleteExecutor(executorId: string) { return this.m5.deleteExecutor(executorId); }
  listPolicies() { return this.m5.listPolicies(); }
  createPolicy(input: Parameters<M5ExecutorsPolicyStore["createPolicy"]>[0]) { return this.m5.createPolicy(input); }
  revokePolicy(policyId: string, reason?: string) { return this.m5.revokePolicy(policyId, reason); }
  listAudits(limit?: number) { return this.m5.listAudits(limit); }
  createOutboundApproval(params: Parameters<M5ExecutorsPolicyStore["createOutboundApproval"]>[0]) {
    return this.m5.createOutboundApproval(params);
  }
  approveOutboundRequest(approvalId: string, actorId: string) { return this.m5.approveOutboundRequest(approvalId, actorId); }
  isOutboundApprovalVerified(approvalId: string, executorId: string) { return this.m5.isOutboundApprovalVerified(approvalId, executorId); }
  listBudgets() { return this.m5.listBudgets(); }
  setBudgetLimit(scope: string, limitUnits: number) { return this.m5.setBudgetLimit(scope, limitUnits); }
  listDeciders() { return this.m5.listDeciders(); }
  upsertDecider(input: Parameters<M5ExecutorsPolicyStore["upsertDecider"]>[0]) { return this.m5.upsertDecider(input); }
  runOnlineBackup() { return this.m5.runOnlineBackup(); }
  listBackups() { return this.m5.listBackups(); }

  // ── M5 Attention delegates ────────────────────────────────────────────────
  enqueueAttention(input: Parameters<M5AttentionStore["enqueueAttention"]>[0]) {
    return this.m5Attention.enqueueAttention(input);
  }
  getAttentionItem(attentionId: string) {
    return this.m5Attention.getAttentionItem(attentionId);
  }
  updateAttentionStatus(
    attentionId: string,
    status: Parameters<M5AttentionStore["updateAttentionStatus"]>[1],
    patch?: Parameters<M5AttentionStore["updateAttentionStatus"]>[2],
  ) {
    return this.m5Attention.updateAttentionStatus(attentionId, status, patch);
  }
  listAttentionItems(filter?: Parameters<M5AttentionStore["listAttentionItems"]>[0]) {
    return this.m5Attention.listAttentionItems(filter);
  }
  getAttentionState(
    targetKind: Parameters<M5AttentionStore["getAttentionState"]>[0],
    targetId: string,
    topicKey: string,
  ) {
    return this.m5Attention.getAttentionState(targetKind, targetId, topicKey);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.controlDb.close(); } catch { /* ignore */ }
    try { this.memoryDb.close(); } catch { /* ignore */ }
    try { this.corpusDb.close(); } catch { /* ignore */ }
    this.dirLock?.release();
  }
}
