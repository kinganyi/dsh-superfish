/**
 * SuperfishEngine — synchronous Layer 2 domain core.
 *
 * Architectural disciplines:
 *  - ZERO imports from `@deepseek-ai/*`, `node:sqlite`, `node:http`, or `react`.
 *  - All writes are synchronous against `StoragePort` and return `DomainResult<T>`
 *    with declarative `effects: Effect[]` processed by Layer 3 (`EffectsOutbox`)
 *    AFTER SQLite transaction commit.
 *  - Four compile-time narrowed `Pick` ports prevent privilege leaks.
 */
import { verifyEventChain } from "./events-hashchain.ts";
import { verifyHashCaliber } from "./hashing.ts";
import { nextId, nowIso } from "./ids.ts";
import {
  detectScopeOverlaps,
  evaluateWriteScope,
  type WriteScopeCheckResult,
} from "./presence-scope.ts";
import {
  computeLineDiff,
  type DiffLine,
  type DocRecordView,
  type PresenceView,
  type ProjectDetailView,
  type ProjectSummaryView,
  type RoomMessageView,
  type RoomView,
  type ScopeOverlapWarning,
  type SessionView,
  type TimelineLinkView,
} from "./projects.ts";
import type {
  CreateProjectInput,
  PostRoomMessageInput,
  StoragePort,
  UpsertSessionInput,
} from "./storage-port.ts";
import { measureAll, type TimelineTaskInput } from "./timeline.ts";
import {
  errResult,
  okResult,
  type DoctorReport,
  type DomainResult,
  type OverviewSummary,
} from "./types.ts";

export class SuperfishEngine {
  private readonly storage: StoragePort;

  constructor(storage: StoragePort) {
    this.storage = storage;
  }

  // ── M0: Core Health, Overview, Doctor, Settings ──────────────────────────

  getOverview(): DomainResult<OverviewSummary> {
    try {
      return okResult(this.storage.getOverviewCounts());
    } catch (err) {
      return errResult("OVERVIEW_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getHealth(): DomainResult<{
    readonly ok: boolean;
    readonly edition: string;
    readonly dataDir: string;
    readonly checkedAt: string;
    readonly databases: ReturnType<StoragePort["getMigrationHealth"]>;
  }> {
    try {
      const databases = this.storage.getMigrationHealth();
      const ok = databases.control.ok && databases.memory.ok && databases.corpus.ok;
      return okResult({
        ok,
        edition: "v2.1-unified",
        dataDir: this.storage.dataDir,
        checkedAt: nowIso(),
        databases,
      });
    } catch (err) {
      return errResult("HEALTH_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  runDoctor(options: { readonly verifyEventChain?: boolean } = {}): DomainResult<DoctorReport> {
    try {
      const databases = this.storage.getMigrationHealth();
      const vectors = this.storage.getMemoryHashVectors();
      const caliber = verifyHashCaliber(vectors.contentVector, vectors.bodyVector);
      const shouldVerifyChain = options.verifyEventChain ?? true;
      const chain = shouldVerifyChain
        ? verifyEventChain(this.storage.iterateAllEvents())
        : {
            ok: true,
            total: this.storage.getOverviewCounts().counts.events,
            verified: 0,
            headSeq: 0,
            headHash: "",
            firstBrokenSeq: null,
            reason: "skipped_by_option",
          };
      const notes: string[] = [];
      if (!caliber.ok) notes.push("mem_meta hash caliber self-verification failed");
      if (!chain.ok) notes.push(`sf_events hash chain broken at seq=${String(chain.firstBrokenSeq)}`);

      const ok =
        databases.control.ok
        && databases.memory.ok
        && databases.corpus.ok
        && caliber.ok
        && chain.ok;

      return okResult({
        ok,
        checkedAt: nowIso(),
        databases,
        hashCaliber: {
          ok: caliber.ok,
          contentVectorOk: caliber.computedContentVector === caliber.expectedContentVector,
          bodyVectorOk: caliber.computedBodyVector === caliber.expectedBodyVector,
        },
        eventChain: {
          ok: chain.ok,
          total: chain.total,
          verified: chain.verified,
          headSeq: chain.headSeq,
          firstBrokenSeq: chain.firstBrokenSeq,
          reason: chain.reason,
        },
        etlReceiptPresent: this.storage.hasEtlReceipt(),
        notes,
      });
    } catch (err) {
      return errResult("DOCTOR_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getSetting(key: string): DomainResult<Record<string, unknown> | null> {
    if (!key || !/^[a-zA-Z0-9._-]{1,64}$/.test(key)) {
      return errResult("INVALID_SETTING_KEY", "Setting key must match /^[a-zA-Z0-9._-]{1,64}$/");
    }
    return okResult(this.storage.getSetting(key));
  }

  updateSettings(
    key: string,
    value: Record<string, unknown>,
    actorId: string,
  ): DomainResult<{ readonly key: string; readonly updatedAt: string }> {
    if (!key || !/^[a-zA-Z0-9._-]{1,64}$/.test(key)) {
      return errResult("INVALID_SETTING_KEY", "Setting key must match /^[a-zA-Z0-9._-]{1,64}$/");
    }
    if (!actorId || actorId.trim().length === 0) {
      return errResult("ACTOR_REQUIRED", "Explicit actor identity is required");
    }
    const traceId = nextId("trace");
    this.storage.setSetting(key, value, actorId);
    const evt = this.storage.appendEvent({
      type: "settings.updated",
      actor: { kind: "human", id: actorId },
      subject: { kind: "setting", id: key },
      payload: { key },
      refs: [{ kind: "setting", id: key }],
      traceId,
    });
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "settings.update",
      targetKind: "setting",
      targetId: key,
      decision: "allow",
      reason: "panel_owner_update",
      traceId,
      eventId: evt.eventId,
    });
    return okResult(
      { key, updatedAt: nowIso() },
      [{ kind: "refresh_panel", scope: "settings" }],
    );
  }

  // ── M1: Projects, Goals, Streams, Sessions, Presence, Timelines, Rooms ──

  listBotsBrief(): DomainResult<ReturnType<StoragePort["listBotsBrief"]>> {
    return okResult(this.storage.listBotsBrief());
  }

  listProjects(): DomainResult<readonly ProjectSummaryView[]> {
    return okResult(this.storage.listProjects());
  }

  getProjectDetail(projectKey: string): DomainResult<ProjectDetailView> {
    if (!projectKey || projectKey.trim().length === 0) {
      return errResult("INVALID_PROJECT_KEY", "Project key is required");
    }
    const detail = this.storage.getProjectDetail(projectKey.trim());
    if (!detail) return errResult("PROJECT_NOT_FOUND", `Project not found: ${projectKey}`);
    return okResult(detail);
  }

  createProject(input: CreateProjectInput, actorId: string): DomainResult<ProjectSummaryView> {
    if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(input.key)) {
      return errResult("INVALID_PROJECT_KEY", "Project key must be lowercase alphanumeric/hyphen/underscore (2-64 chars)");
    }
    if (!input.name || input.name.trim().length === 0) {
      return errResult("INVALID_PROJECT_NAME", "Project name is required");
    }
    try {
      const created = this.storage.createProject(input);
      const traceId = nextId("trace");
      const evt = this.storage.appendEvent({
        type: "project.created",
        actor: { kind: "human", id: actorId },
        subject: { kind: "project", id: created.projectId },
        payload: { key: created.key, name: created.name, type: created.type, rootPath: created.rootPath },
        refs: [{ kind: "project", id: created.projectId }],
        traceId,
      });
      this.storage.appendAudit({
        actorKind: "human",
        actorId,
        action: "project.create",
        targetKind: "project",
        targetId: created.projectId,
        decision: "allow",
        reason: "owner_action",
        traceId,
        eventId: evt.eventId,
      });
      return okResult(created, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("PROJECT_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  bindProjectRoot(projectKey: string, rootPath: string | null, actorId: string): DomainResult<ProjectSummaryView> {
    if (rootPath && /(^|[\\/])\.\.([\\/]|$)|\0/.test(rootPath)) {
      return errResult("INVALID_ROOT_PATH", "root_path cannot contain traversal segments or null bytes");
    }
    const updated = this.storage.bindProjectRoot(projectKey, rootPath);
    if (!updated) return errResult("PROJECT_NOT_FOUND", `Project not found: ${projectKey}`);
    const traceId = nextId("trace");
    const evt = this.storage.appendEvent({
      type: "project.root_bound",
      actor: { kind: "human", id: actorId },
      subject: { kind: "project", id: updated.projectId },
      payload: { key: updated.key, rootPath: updated.rootPath },
      refs: [{ kind: "project", id: updated.projectId }],
      traceId,
    });
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "project.bind_root",
      targetKind: "project",
      targetId: updated.projectId,
      decision: "allow",
      reason: "owner_action",
      traceId,
      eventId: evt.eventId,
    });
    return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  saveProjectGoal(
    projectKey: string,
    title: string,
    content: string,
    actorId: string,
  ): DomainResult<DocRecordView> {
    if (!content || content.trim().length === 0) {
      return errResult("EMPTY_GOAL_CONTENT", "Goal document content cannot be empty");
    }
    const doc = this.storage.saveProjectGoal(projectKey, title, content, actorId);
    if (!doc) return errResult("PROJECT_NOT_FOUND", `Project not found: ${projectKey}`);
    const traceId = nextId("trace");
    this.storage.appendEvent({
      type: "project.goal_updated",
      actor: { kind: "human", id: actorId },
      subject: { kind: "doc", id: doc.docId },
      payload: { projectKey, version: doc.version, sha256: doc.sha256, path: doc.path },
      refs: [
        { kind: "doc", id: doc.docId },
        ...(doc.projectId ? [{ kind: "project", id: doc.projectId }] : []),
      ],
      traceId,
    });
    return okResult(doc, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  readDocContent(
    docId: string,
    compareToDocId?: string | null,
  ): DomainResult<{
    readonly doc: DocRecordView;
    readonly content: string;
    readonly diff?: readonly DiffLine[];
  }> {
    const res = this.storage.readDocContent(docId);
    if (!res) return errResult("DOC_NOT_FOUND", `Document not found: ${docId}`);
    if (compareToDocId) {
      const prev = this.storage.readDocContent(compareToDocId);
      if (prev) {
        return okResult({
          ...res,
          diff: computeLineDiff(prev.content, res.content),
        });
      }
    }
    return okResult(res);
  }

  updateStreamWeight(
    projectKey: string,
    streamId: string,
    weight: number,
    actorId: string,
  ): DomainResult<{ readonly projectKey: string; readonly streamId: string; readonly weight: number }> {
    if (!Number.isFinite(weight) || weight < 0 || weight > 1000) {
      return errResult("INVALID_WEIGHT", "Display weight must be between 0 and 1000");
    }
    const ok = this.storage.updateStreamWeight(projectKey, streamId, weight, actorId);
    if (!ok) return errResult("STREAM_NOT_FOUND", `Stream ${streamId} not found in project ${projectKey}`);
    this.storage.appendEvent({
      type: "stream.weight_updated",
      actor: { kind: "human", id: actorId },
      subject: { kind: "stream", id: streamId },
      payload: { projectKey, streamId, progressWeight: weight, displayOnly: true },
      refs: [{ kind: "stream", id: streamId }],
      traceId: nextId("trace"),
    });
    return okResult({ projectKey, streamId, weight }, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  upsertSession(input: UpsertSessionInput): DomainResult<SessionView> {
    if (!input.host || !input.sessionId) {
      return errResult("INVALID_SESSION", "host and sessionId are required");
    }
    const sess = this.storage.upsertSession(input);
    return okResult(sess, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  listSessions(filter?: {
    readonly projectId?: string | null;
    readonly unassignedOnly?: boolean;
  }): DomainResult<readonly SessionView[]> {
    return okResult(this.storage.listSessions(filter));
  }

  claimSessionToProject(
    sessionUid: string,
    projectId: string,
    streamId: string | null,
    actorId: string,
  ): DomainResult<SessionView> {
    const updated = this.storage.claimSessionToProject(sessionUid, projectId, streamId);
    if (!updated) return errResult("CLAIM_FAILED", "Session or project not found");
    this.storage.appendEvent({
      type: "session.claimed",
      actor: { kind: "human", id: actorId },
      subject: { kind: "session", id: sessionUid },
      payload: { projectId, streamId },
      refs: [
        { kind: "session", id: sessionUid },
        { kind: "project", id: projectId },
      ],
      traceId: nextId("trace"),
    });
    return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  switchSessionBot(sessionUid: string, botId: string, actorId: string): DomainResult<SessionView> {
    const updated = this.storage.switchSessionBot(sessionUid, botId);
    if (!updated) return errResult("BOT_SWITCH_FAILED", "Session or active BOT not found");
    this.storage.appendEvent({
      type: "session.bot_switched",
      actor: { kind: "human", id: actorId },
      subject: { kind: "session", id: sessionUid },
      payload: { botId, botName: updated.botName },
      refs: [
        { kind: "session", id: sessionUid },
        { kind: "bot", id: botId },
      ],
      traceId: nextId("trace"),
    });
    return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  syncTimelineTree(params: {
    readonly dshSessionId: string;
    readonly dshTreeId: string;
    readonly treeTitle: string;
    readonly treeCreatedAt?: string | null;
    readonly treeUpdatedAt?: string | null;
    readonly tasks: readonly TimelineTaskInput[];
  }): DomainResult<TimelineLinkView> {
    const measured = measureAll(params.tasks).get(null)!;
    const link = this.storage.upsertTimelineLink({
      dshSessionId: params.dshSessionId,
      dshTreeId: params.dshTreeId,
      treeTitle: params.treeTitle,
      treeCreatedAt: params.treeCreatedAt,
      treeUpdatedAt: params.treeUpdatedAt,
      metrics: measured,
    });
    return okResult(link, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  upsertPresence(params: {
    readonly sessionUid: string;
    readonly writeScopes?: readonly string[];
    readonly activeFiles?: readonly string[];
    readonly status?: "active" | "idle" | "ended";
  }): DomainResult<PresenceView> {
    const updated = this.storage.upsertPresence(params);
    if (!updated) return errResult("SESSION_NOT_FOUND", `Session not found: ${params.sessionUid}`);
    return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  checkSessionWriteScope(
    hostSessionId: string,
    targetPaths: readonly string[],
  ): WriteScopeCheckResult {
    const sess = this.storage.getSessionByHostId("dsh", hostSessionId);
    if (!sess) return { allowed: true };
    const pres = this.storage.getPresenceBySession(sess.sessionUid);
    if (!pres || pres.writeScopes.length === 0) return { allowed: true };
    return evaluateWriteScope(pres.writeScopes, targetPaths);
  }

  recordDiskEvidence(params: {
    readonly hostSessionId: string;
    readonly toolName: string;
    readonly paths: readonly string[];
    readonly isError: boolean;
  }): DomainResult<PresenceView | null> {
    if (params.isError || params.paths.length === 0) return okResult(null);
    const sess = this.storage.getSessionByHostId("dsh", params.hostSessionId);
    if (!sess) return okResult(null);
    const prev = this.storage.getPresenceBySession(sess.sessionUid);
    const mergedFiles = [...(prev?.activeFiles ?? []), ...params.paths];
    const updated = this.storage.upsertPresence({
      sessionUid: sess.sessionUid,
      activeFiles: mergedFiles,
      status: "active",
    });
    return okResult(updated);
  }

  listPresence(projectId?: string | null): DomainResult<{
    readonly entries: readonly PresenceView[];
    readonly overlaps: readonly ScopeOverlapWarning[];
  }> {
    const entries = this.storage.listPresence(projectId);
    return okResult({
      entries,
      overlaps: detectScopeOverlaps(entries),
    });
  }

  createRoom(
    projectId: string | null,
    name: string,
    topic: string,
    actorId: string,
  ): DomainResult<RoomView> {
    if (!name || name.trim().length === 0) {
      return errResult("INVALID_ROOM_NAME", "Room name is required");
    }
    const room = this.storage.createRoom(projectId, name, topic, actorId);
    this.storage.appendEvent({
      type: "room.created",
      actor: { kind: "human", id: actorId },
      subject: { kind: "room", id: room.roomId },
      payload: { name: room.name, topic: room.topic, projectId },
      refs: [
        { kind: "room", id: room.roomId },
        ...(projectId ? [{ kind: "project", id: projectId }] : []),
      ],
      traceId: nextId("trace"),
    });
    return okResult(room, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  listRooms(projectId?: string | null): DomainResult<readonly RoomView[]> {
    return okResult(this.storage.listRooms(projectId));
  }

  postRoomMessage(input: PostRoomMessageInput): DomainResult<RoomMessageView> {
    if (!input.body || input.body.trim().length === 0) {
      return errResult("EMPTY_MESSAGE", "Message body cannot be empty");
    }
    const msg = this.storage.postRoomMessage(input);
    if (!msg) return errResult("ROOM_NOT_FOUND", `Room not found: ${input.roomId}`);
    return okResult(msg, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  listRoomMessages(roomId: string, limit?: number): DomainResult<readonly RoomMessageView[]> {
    return okResult(this.storage.listRoomMessages(roomId, limit));
  }

  close(): void {
    this.storage.close();
  }
}

/**
 * Compile-time narrowed engine ports (`Pick<SuperfishEngine, ...>`).
 * `EngineForTools` physically CANNOT access Human Gates, project root mutation,
 * stream weight mutation, or admin/settings operations.
 */
export type EngineForTools = Pick<
  SuperfishEngine,
  | "getOverview"
  | "getHealth"
  | "getSetting"
  | "listProjects"
  | "getProjectDetail"
  | "readDocContent"
  | "listSessions"
  | "listPresence"
  | "listRooms"
  | "listRoomMessages"
  | "postRoomMessage"
  | "upsertPresence"
>;

export type EngineForPanel = Pick<
  SuperfishEngine,
  | "getOverview"
  | "getHealth"
  | "runDoctor"
  | "getSetting"
  | "updateSettings"
  | "listBotsBrief"
  | "listProjects"
  | "getProjectDetail"
  | "createProject"
  | "bindProjectRoot"
  | "saveProjectGoal"
  | "readDocContent"
  | "updateStreamWeight"
  | "listSessions"
  | "claimSessionToProject"
  | "switchSessionBot"
  | "listPresence"
  | "upsertPresence"
  | "createRoom"
  | "listRooms"
  | "postRoomMessage"
  | "listRoomMessages"
>;

export type EngineForRuntime = Pick<
  SuperfishEngine,
  | "getOverview"
  | "getHealth"
  | "getSetting"
  | "upsertSession"
  | "syncTimelineTree"
  | "upsertPresence"
  | "checkSessionWriteScope"
  | "recordDiskEvidence"
>;

export type EngineForWorker = Pick<
  SuperfishEngine,
  "getOverview" | "getHealth" | "getSetting"
>;
