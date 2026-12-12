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
import {
  parseFunctionPackage,
  planDynamicDelegation,
  serializeFunctionPackage,
  type BotDetailView,
  type BotWriterView,
  type DelegationPlanResult,
  type FunctionBriefView,
  type FunctionCaseKind,
  type FunctionCaseSource,
  type FunctionCaseView,
  type FunctionDetailView,
  type FunctionLevel,
  type FunctionPackage,
  type FunctionStatus,
  type FunctionStepDraft,
} from "./bots-functions.ts";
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
  type ProjectKeyResultView,
  type ProjectPatrolReport,
  type ProjectRootView,
  type ProjectSummaryView,
  type QuestionAnswerItem,
  type QuestionItemSpec,
  type QuestionTicketStatus,
  type QuestionTicketView,
  type RoomMessageView,
  type RoomView,
  type ScopeOverlapWarning,
  type SessionView,
  type StreamView,
  type TimelineLinkView,
} from "./projects.ts";
import type {
  CreateProjectInput,
  PostRoomMessageInput,
  StoragePort,
  UpsertSessionInput,
} from "./storage-port.ts";
import type {
  AnalysisBatchView,
  AnalysisOverviewView,
  DecisionProposalView,
  EvolutionInboxView,
} from "./decision-evolution.ts";
import {
  DECIDER_KINDS,
  evaluateSixLayerPolicy,
  isValidDeciderKind,
  validateExecutorCommand,
  type AiBudgetView,
  type AuditRowView,
  type BackupManifestView,
  type DeciderView,
  type ExecutorProbeStatus,
  type ExecutorView,
  type PolicyView,
  type SixLayerPolicyInput,
  type SixLayerPolicyVerdict,
} from "./executors-policy.ts";
import {
  DEFAULT_EXECUTOR_SEEDS,
  FLAGSHIP_BOT_AVOID,
  FLAGSHIP_BOT_EXPECTED,
  FLAGSHIP_BOT_PROMPT,
  FLAGSHIP_BOT_WHEN,
  FLAGSHIP_PM_FUNCTION_PACKAGE,
} from "./flagship-preset.ts";
import type {
  FederatedSearchHit,
  FederatedSearchResponse,
  ProvenanceGraph,
  ProvenanceNodeKind,
} from "./search-provenance.ts";
import type {
  InjectContextBundle,
  MemoryEntryView,
  PushCandidate,
  VaultBrokenLinkView,
  VaultDocDetailView,
  VaultDocSummaryView,
  VaultImportBatchView,
} from "./vault-push.ts";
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
    if (input.key !== undefined && input.key.trim().length > 0 && !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(input.key.trim())) {
      return errResult("INVALID_PROJECT_KEY", "项目标识须为小写字母、数字或短横线（2-64 位）");
    }
    if (!input.name || input.name.trim().length === 0) {
      return errResult("INVALID_PROJECT_NAME", "项目名称不能为空");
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

  /**
   * Adds a local working directory binding to a project (or specific stream).
   * Supports BOTH human owners AND authorized BOTs (verified via 6-layer policy `project.root.bind`).
   */
  addProjectRoot(params: {
    readonly projectKey: string;
    readonly path: string;
    readonly label?: string;
    readonly streamId?: string | null;
    readonly actorKind?: "human" | "bot" | "worker" | "panel";
    readonly actorId: string;
  }): DomainResult<ProjectRootView> {
    const actorKind = params.actorKind ?? "human";
    if (!params.path || params.path.trim().length === 0 || /(^|[\\/])\.\.([\\/]|$)|\0/.test(params.path)) {
      return errResult("INVALID_ROOT_PATH", "目录路径无效或包含非法穿越段");
    }
    const detail = this.storage.getProjectDetail(params.projectKey);
    if (!detail) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);

    // Policy check when invoked by non-human (e.g. PM / Leader BOT)
    if (actorKind !== "human") {
      const check = this.evaluatePolicy({
        actorKind,
        actorId: params.actorId,
        capability: "project.root.bind",
        scopeKind: "project",
        scopeId: detail.project.projectId,
        auditAction: "project.root.bind",
        auditTargetKind: "project",
        auditTargetId: detail.project.projectId,
      });
      if (!check.ok || !check.data.allowed) {
        return errResult("POLICY_DENIED", check.ok ? check.data.reason : check.message);
      }
    }

    const added = this.storage.addProjectRoot({
      projectKey: detail.project.key,
      path: params.path,
      label: params.label,
      streamId: params.streamId ?? null,
      addedBy: `${actorKind}:${params.actorId}`,
    });
    if (!added) return errResult("ROOT_ADD_FAILED", "绑定工作目录失败");

    const traceId = nextId("trace");
    const evt = this.storage.appendEvent({
      type: "project.root_added",
      actor: { kind: actorKind, id: params.actorId },
      subject: { kind: "project", id: detail.project.projectId },
      payload: { rootId: added.rootId, path: added.path, label: added.label, streamId: added.streamId },
      refs: [{ kind: "project", id: detail.project.projectId }],
      traceId,
    });
    if (actorKind === "human") {
      this.storage.appendAudit({
        actorKind: "human",
        actorId: params.actorId,
        action: "project.root.bind",
        targetKind: "project",
        targetId: detail.project.projectId,
        decision: "allow",
        reason: `bound_dir:${added.path}`,
        traceId,
        eventId: evt.eventId,
      });
    }
    return okResult(added, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  removeProjectRoot(projectKey: string, rootId: string, actorId: string): DomainResult<{ readonly removed: boolean }> {
    const ok = this.storage.removeProjectRoot(projectKey, rootId);
    if (!ok) return errResult("ROOT_NOT_FOUND", "未找到对应的工作目录绑定");
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "project.root.unbind",
      targetKind: "project_root",
      targetId: rootId,
      decision: "allow",
      reason: "owner_unbound_directory",
      traceId: nextId("trace"),
    });
    return okResult({ removed: true }, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  createStream(params: {
    readonly projectKey: string;
    readonly name: string;
    readonly description?: string;
    readonly leaderBotId?: string | null;
    readonly weight?: number;
    readonly actorId: string;
  }): DomainResult<StreamView> {
    if (!params.name || params.name.trim().length === 0) {
      return errResult("INVALID_STREAM_NAME", "工作线名称不能为空");
    }
    const created = this.storage.createStream(params);
    if (!created) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);
    this.storage.appendEvent({
      type: "stream.created",
      actor: { kind: "human", id: params.actorId },
      subject: { kind: "stream", id: created.streamId },
      payload: { projectId: created.projectId, name: created.name, leaderBotId: created.leaderBotId, weight: created.progressWeight },
      refs: [
        { kind: "project", id: created.projectId },
        { kind: "stream", id: created.streamId },
      ],
      traceId: nextId("trace"),
    });
    return okResult(created, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  updateStreamLeader(
    projectKey: string,
    streamId: string,
    leaderBotId: string | null,
    actorId: string,
    leaderSessionUid?: string | null,
  ): DomainResult<StreamView> {
    const updated = this.storage.updateStreamLeader(projectKey, streamId, leaderBotId, leaderSessionUid);
    if (!updated) return errResult("STREAM_NOT_FOUND", "未找到对应工作线");
    this.storage.appendEvent({
      type: "stream.leader_assigned",
      actor: { kind: "human", id: actorId },
      subject: { kind: "stream", id: updated.streamId },
      payload: { leaderBotId: updated.leaderBotId, leaderSessionUid: updated.leaderSessionUid },
      refs: [
        { kind: "project", id: updated.projectId },
        { kind: "stream", id: updated.streamId },
      ],
      traceId: nextId("trace"),
    });
    return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  setProjectGovernance(
    projectKey: string,
    patch: { readonly defaultBotId?: string | null; readonly leaderQuestionIntercept?: boolean },
    actorId: string,
  ): DomainResult<ProjectSummaryView> {
    const updated = this.storage.setProjectGovernance(projectKey, patch);
    if (!updated) return errResult("PROJECT_NOT_FOUND", `未找到项目：${projectKey}`);
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "project.governance.update",
      targetKind: "project",
      targetId: updated.projectId,
      decision: "allow",
      reason: `intercept=${String(updated.leaderQuestionIntercept)}`,
      traceId: nextId("trace"),
    });
    return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  upsertKeyResult(params: {
    readonly projectKey: string;
    readonly krId?: string;
    readonly streamId?: string | null;
    readonly title: string;
    readonly acceptance?: string;
    readonly status?: ProjectKeyResultView["status"];
    readonly ownerBotId?: string | null;
    readonly progressPct?: number;
    readonly actorId: string;
  }): DomainResult<ProjectKeyResultView> {
    if (!params.title || params.title.trim().length === 0) {
      return errResult("INVALID_KR_TITLE", "关键成果标题不能为空");
    }
    const saved = this.storage.upsertKeyResult(params);
    if (!saved) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);
    this.storage.appendEvent({
      type: "project.kr.upserted",
      actor: { kind: "human", id: params.actorId },
      subject: { kind: "key_result", id: saved.krId },
      payload: { projectId: saved.projectId, title: saved.title, status: saved.status, progressPct: saved.progressPct },
      refs: [{ kind: "project", id: saved.projectId }],
      traceId: nextId("trace"),
    });
    return okResult(saved, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  deleteKeyResult(krId: string): DomainResult<{ readonly deleted: boolean }> {
    const ok = this.storage.deleteKeyResult(krId);
    if (!ok) return errResult("KR_NOT_FOUND", "未找到关键成果");
    return okResult({ deleted: true }, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  patrolProject(projectKey: string): DomainResult<ProjectPatrolReport> {
    const report = this.storage.patrolProject(projectKey);
    if (!report) return errResult("PROJECT_NOT_FOUND", `未找到项目：${projectKey}`);
    return okResult(report);
  }

  createQuestionTicket(params: {
    readonly projectId: string | null;
    readonly streamId: string | null;
    readonly sourceSessionUid: string | null;
    readonly sourceHostSessionId: string;
    readonly sourceBotId: string | null;
    readonly leaderBotId: string | null;
    readonly leaderSessionUid: string | null;
    readonly dshCallId?: string | null;
    readonly questions: readonly QuestionItemSpec[];
    readonly status?: QuestionTicketStatus;
  }): DomainResult<QuestionTicketView> {
    const created = this.storage.createQuestionTicket(params);
    if (created.projectId) {
      const room = this.storage.ensureSteeringRoom(created.projectId, "system");
      const firstQ = created.questions[0]?.question ?? "新执行提问";
      const summary =
        created.status === "awaiting_human"
          ? `【待您必答 · 执行暂停】${created.sourceBotName ?? "执行成员"} 提问：${firstQ}`
          : `【现场提问已转交负责人】${created.sourceBotName ?? "执行成员"} → ${created.leaderBotName ?? "团队负责人"}：${firstQ}`;
      this.storage.postRoomMessage({
        roomId: room.roomId,
        sessionUid: created.sourceSessionUid,
        botId: created.sourceBotId,
        actor: created.sourceBotName ?? "执行成员",
        kind: created.status === "awaiting_human" ? "decision" : "status",
        body: summary,
        refs: [created.ticketId],
      });
    }
    return okResult(created, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  listQuestionTickets(filter?: {
    readonly projectId?: string | null;
    readonly status?: QuestionTicketStatus;
    readonly limit?: number;
  }): DomainResult<readonly QuestionTicketView[]> {
    return okResult(this.storage.listQuestionTickets(filter));
  }

  getQuestionTicket(ticketId: string): DomainResult<QuestionTicketView> {
    const t = this.storage.getQuestionTicket(ticketId);
    if (!t) return errResult("TICKET_NOT_FOUND", `未找到提问单：${ticketId}`);
    return okResult(t);
  }

  escalateQuestionTicket(params: {
    readonly ticketId: string;
    readonly target: "pm" | "human";
    readonly leaderContext: string;
    readonly recommendation?: string;
    readonly actorKind: string;
    readonly actorId: string;
  }): DomainResult<QuestionTicketView> {
    const updated = this.storage.escalateQuestionTicket(params);
    if (!updated) return errResult("TICKET_NOT_OPEN", "该提问单已处理完成或不存在");
    if (updated.projectId) {
      const room = this.storage.ensureSteeringRoom(updated.projectId, params.actorId);
      const firstQ = updated.questions[0]?.question ?? "";
      this.storage.postRoomMessage({
        roomId: room.roomId,
        botId: updated.leaderBotId,
        actor: updated.leaderBotName ?? params.actorId,
        kind: "decision",
        body:
          params.target === "human"
            ? `【升级至人类必答 · 执行已阻塞】原问题：${firstQ}\n负责人背景说明：${params.leaderContext}${params.recommendation ? `\n建议方案：${params.recommendation}` : ""}`
            : `【升级至项目经理】原问题：${firstQ}\n背景说明：${params.leaderContext}`,
        refs: [updated.ticketId],
      });
    }
    return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
  }

  resolveQuestionTicket(params: {
    readonly ticketId: string;
    readonly status: "answered" | "aborted" | "timed_out";
    readonly answers?: readonly QuestionAnswerItem[] | null;
    readonly handledByKind?: string;
    readonly handledById?: string;
  }): DomainResult<QuestionTicketView> {
    const updated = this.storage.resolveQuestionTicket(params);
    if (!updated) return errResult("TICKET_NOT_OPEN", "该提问单已关闭或不存在");
    if (updated.projectId && params.status === "answered") {
      const room = this.storage.ensureSteeringRoom(updated.projectId, params.handledById ?? "owner");
      const ansPreview = (params.answers ?? [])
        .map((a) => [...a.selected, ...(a.custom ? [a.custom] : [])].join(" / "))
        .filter(Boolean)
        .join("；");
      const byLabel = params.handledByKind === "human" ? "您（人类拍板）" : (updated.leaderBotName ?? params.handledById ?? "负责人");
      this.storage.postRoomMessage({
        roomId: room.roomId,
        actor: byLabel,
        kind: "decision",
        body: `【已答复并恢复执行】答复人：${byLabel} → ${ansPreview || "已确认继续"}`,
        refs: [updated.ticketId],
      });
    }
    return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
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

  getSessionByHostId(host: string, hostSessionId: string): DomainResult<SessionView | null> {
    return okResult(this.storage.getSessionByHostId(host, hostSessionId));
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

  // ── M2: BOT x Function Binary Ontology, Single-Writer, Skills & Delegation ─

  listBots(): DomainResult<readonly BotDetailView[]> {
    return okResult(this.storage.listBots());
  }

  getBotDetail(botId: string): DomainResult<BotDetailView> {
    const bot = this.storage.getBotDetail(botId);
    if (!bot) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
    return okResult(bot);
  }

  createBot(
    input: Parameters<StoragePort["createBot"]>[0],
    actorId: string,
  ): DomainResult<BotDetailView> {
    if (!input.name || input.name.trim().length === 0) {
      return errResult("INVALID_BOT_NAME", "BOT name is required");
    }
    try {
      const created = this.storage.createBot(input, actorId);
      const traceId = nextId("trace");
      const evt = this.storage.appendEvent({
        type: "bot.created",
        actor: { kind: "human", id: actorId },
        subject: { kind: "bot", id: created.botId },
        payload: { name: created.name, scopeKind: created.scopeKind, scopeId: created.scopeId },
        refs: [{ kind: "bot", id: created.botId }],
        traceId,
      });
      this.storage.appendAudit({
        actorKind: "human",
        actorId,
        action: "bot.create",
        targetKind: "bot",
        targetId: created.botId,
        decision: "allow",
        reason: "owner_action",
        traceId,
        eventId: evt.eventId,
      });
      return okResult(created, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  updateBotVersion(
    botId: string,
    input: Parameters<StoragePort["updateBotVersion"]>[1],
    actorId: string,
  ): DomainResult<BotDetailView> {
    const current = this.storage.getBotDetail(botId);
    if (!current) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
    if (
      current.avoidFrozen
      && input.avoidText !== undefined
      && input.avoidText !== (current.currentVersion?.avoidText ?? "")
    ) {
      return errResult(
        "BOT_AVOID_FROZEN",
        "该 BOT 的红线（avoid）已不可逆冻结，禁止修改或清空",
      );
    }
    try {
      const updated = this.storage.updateBotVersion(botId, input, actorId);
      if (!updated) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
      this.storage.appendEvent({
        type: "bot.version_updated",
        actor: { kind: "human", id: actorId },
        subject: { kind: "bot", id: botId },
        payload: { version: updated.activeVersion },
        refs: [{ kind: "bot", id: botId }],
        traceId: nextId("trace"),
      });
      return okResult(updated, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_UPDATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). Irreversible! */
  freezeAvoid(botId: string, actorId: string): DomainResult<BotDetailView> {
    const updated = this.storage.freezeBotAvoid(botId, actorId);
    if (!updated) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
    const traceId = nextId("trace");
    const evt = this.storage.appendEvent({
      type: "bot.avoid_frozen",
      actor: { kind: "human", id: actorId },
      subject: { kind: "bot", id: botId },
      payload: { botId, activeVersion: updated.activeVersion, irreversible: true },
      refs: [{ kind: "bot", id: botId }],
      traceId,
    });
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "bot.freeze_avoid",
      targetKind: "bot",
      targetId: botId,
      decision: "allow",
      reason: "irreversible_human_gate",
      traceId,
      eventId: evt.eventId,
    });
    return okResult(updated, [{ kind: "refresh_panel", scope: "bots" }]);
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). */
  setFlagshipBot(botId: string, actorId: string): DomainResult<BotDetailView> {
    const updated = this.storage.setFlagshipBot(botId);
    if (!updated) return errResult("BOT_NOT_FOUND", `Active BOT not found: ${botId}`);
    const traceId = nextId("trace");
    this.storage.appendEvent({
      type: "bot.flagship_set",
      actor: { kind: "human", id: actorId },
      subject: { kind: "bot", id: botId },
      payload: { botId, name: updated.name },
      refs: [{ kind: "bot", id: botId }],
      traceId,
    });
    return okResult(updated, [{ kind: "refresh_panel", scope: "bots" }]);
  }

  acquireBotWriter(botId: string, sessionUid: string, ttlMs?: number): DomainResult<BotWriterView> {
    try {
      const res = this.storage.acquireBotWriter(botId, sessionUid, ttlMs);
      if (!res.ok) return errResult(res.code, res.message);
      return okResult(res.writer, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_WRITER_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Program-Exclusive / Owner Gate (NOT exposed on `EngineForTools`). */
  transferWriter(
    botId: string,
    fromSessionUid: string,
    toSessionUid: string,
    reason: string,
    actorId: string,
  ): DomainResult<BotWriterView> {
    try {
      const res = this.storage.transferBotWriter(botId, fromSessionUid, toSessionUid, reason);
      if (!res.ok) return errResult(res.code, res.message);
      const traceId = nextId("trace");
      const evt = this.storage.appendEvent({
        type: "bot.writer_transferred",
        actor: { kind: "human", id: actorId },
        subject: { kind: "bot", id: botId },
        payload: { fromSessionUid, toSessionUid, reason },
        refs: [{ kind: "bot", id: botId }, { kind: "session", id: toSessionUid }],
        traceId,
      });
      this.storage.appendAudit({
        actorKind: "human",
        actorId,
        action: "bot.writer.transfer",
        targetKind: "bot",
        targetId: botId,
        decision: "allow",
        reason: reason || "explicit_transfer",
        traceId,
        eventId: evt.eventId,
      });
      return okResult(res.writer, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_WRITER_TRANSFER_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Program-Exclusive / Owner Gate (NOT exposed on `EngineForTools`). */
  takeoverWriter(
    botId: string,
    toSessionUid: string,
    reason: string,
    actorId: string,
    force: boolean = false,
  ): DomainResult<BotWriterView> {
    try {
      const res = this.storage.takeoverBotWriter(botId, toSessionUid, reason, force);
      if (!res.ok) return errResult(res.code, res.message);
      const traceId = nextId("trace");
      this.storage.appendEvent({
        type: "bot.writer_taken_over",
        actor: { kind: "human", id: actorId },
        subject: { kind: "bot", id: botId },
        payload: { toSessionUid, reason, force },
        refs: [{ kind: "bot", id: botId }, { kind: "session", id: toSessionUid }],
        traceId,
      });
      return okResult(res.writer, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_WRITER_TAKEOVER_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  mountBotFunction(
    botId: string,
    functionId: string,
    note: string,
    actorId: string,
  ): DomainResult<{ readonly botId: string; readonly functionId: string }> {
    const ok = this.storage.mountBotFunction(botId, functionId, note, actorId);
    if (!ok) return errResult("MOUNT_FAILED", "BOT or Function not found");
    this.storage.appendEvent({
      type: "bot.function_mounted",
      actor: { kind: "human", id: actorId },
      subject: { kind: "bot", id: botId },
      payload: { botId, functionId, note },
      refs: [{ kind: "bot", id: botId }, { kind: "function", id: functionId }],
      traceId: nextId("trace"),
    });
    return okResult(
      { botId, functionId },
      [
        { kind: "invalidate_skills", reason: `mounted:${botId}:${functionId}` },
        { kind: "refresh_panel", scope: "bots" },
      ],
    );
  }

  unmountBotFunction(
    botId: string,
    functionId: string,
    actorId: string,
  ): DomainResult<{ readonly botId: string; readonly functionId: string; readonly signalId: string }> {
    const ok = this.storage.unmountBotFunction(botId, functionId, actorId);
    if (!ok) return errResult("UNMOUNT_FAILED", "Active mount not found");
    // Strongest negative feedback signal: actively unmounting a function feeds HumanSignalBus!
    const sig = this.storage.recordUnmountFeedbackSignal(botId, functionId, actorId);
    this.storage.appendEvent({
      type: "bot.function_unmounted",
      actor: { kind: "human", id: actorId },
      subject: { kind: "bot", id: botId },
      payload: { botId, functionId, signalId: sig.signalId, distilledCaseId: sig.distilledCaseId },
      refs: [{ kind: "bot", id: botId }, { kind: "function", id: functionId }],
      traceId: nextId("trace"),
    });
    return okResult(
      { botId, functionId, signalId: sig.signalId },
      [
        { kind: "invalidate_skills", reason: `unmounted:${botId}:${functionId}` },
        { kind: "refresh_panel", scope: "bots" },
      ],
    );
  }

  listFunctions(filter?: { readonly status?: FunctionStatus }): DomainResult<readonly FunctionBriefView[]> {
    return okResult(this.storage.listFunctions(filter));
  }

  getFunctionDetail(functionIdOrSlug: string): DomainResult<FunctionDetailView> {
    const fn = this.storage.getFunctionDetail(functionIdOrSlug);
    if (!fn) return errResult("FUNCTION_NOT_FOUND", `Function not found: ${functionIdOrSlug}`);
    return okResult(fn);
  }

  listPublishedFunctionsForSkills(): DomainResult<readonly FunctionDetailView[]> {
    return okResult(this.storage.listPublishedFunctionsDetailed());
  }

  createFunction(
    input: {
      readonly slug: string;
      readonly name: string;
      readonly summary: string;
      readonly level?: FunctionLevel;
      readonly covers?: readonly string[];
      readonly doesNotCover?: readonly string[];
      readonly body?: string;
      readonly steps?: readonly FunctionStepDraft[];
      readonly status?: FunctionStatus;
      readonly ownerBotId?: string | null;
    },
    actorId: string,
  ): DomainResult<FunctionDetailView> {
    if (!input.name || input.name.trim().length === 0) {
      return errResult("INVALID_FUNCTION_NAME", "Function name is required");
    }
    if (!input.summary || input.summary.trim().length === 0) {
      return errResult("INVALID_FUNCTION_SUMMARY", "Function summary is required");
    }
    try {
      const created = this.storage.createFunction(input, actorId);
      this.storage.appendEvent({
        type: "function.created",
        actor: { kind: "human", id: actorId },
        subject: { kind: "function", id: created.functionId },
        payload: { slug: created.slug, name: created.name, status: created.status },
        refs: [{ kind: "function", id: created.functionId }],
        traceId: nextId("trace"),
      });
      return okResult(created, [
        ...(created.status === "published"
          ? [{ kind: "invalidate_skills" as const, reason: `created:${created.slug}` }]
          : []),
        { kind: "refresh_panel", scope: "bots" },
      ]);
    } catch (err) {
      return errResult("FUNCTION_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  importFunctionPackage(
    rawText: string,
    actorId: string,
    publishImmediately: boolean = false,
  ): DomainResult<FunctionDetailView> {
    const parsed = parseFunctionPackage(rawText);
    if (!parsed.ok) return errResult("INVALID_FUNCTION_PACKAGE", parsed.message);
    try {
      const fn = this.storage.importFunctionPackage(parsed.pkg, actorId, publishImmediately);
      this.storage.appendEvent({
        type: "function.imported",
        actor: { kind: "human", id: actorId },
        subject: { kind: "function", id: fn.functionId },
        payload: { slug: fn.slug, revision: fn.revision, status: fn.status, stepCount: fn.steps.length },
        refs: [{ kind: "function", id: fn.functionId }],
        traceId: nextId("trace"),
      });
      return okResult(fn, [
        { kind: "invalidate_skills", reason: `imported:${fn.slug}` },
        { kind: "refresh_panel", scope: "bots" },
      ]);
    } catch (err) {
      return errResult("FUNCTION_IMPORT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  exportFunctionPackage(functionIdOrSlug: string): DomainResult<{
    readonly markdown: string;
    readonly json: FunctionPackage;
  }> {
    const fn = this.storage.getFunctionDetail(functionIdOrSlug);
    if (!fn) return errResult("FUNCTION_NOT_FOUND", `Function not found: ${functionIdOrSlug}`);
    return okResult(serializeFunctionPackage(fn));
  }

  setFunctionStatus(
    functionId: string,
    status: FunctionStatus,
    actorId: string,
    reason?: string,
  ): DomainResult<FunctionDetailView> {
    const updated = this.storage.setFunctionStatus(functionId, status, actorId, reason);
    if (!updated) return errResult("FUNCTION_NOT_FOUND", `Function not found: ${functionId}`);
    const traceId = nextId("trace");
    const evt = this.storage.appendEvent({
      type: "function.status_changed",
      actor: { kind: "human", id: actorId },
      subject: { kind: "function", id: functionId },
      payload: { slug: updated.slug, status, reason: reason ?? "" },
      refs: [{ kind: "function", id: functionId }],
      traceId,
    });
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: `function.status.${status}`,
      targetKind: "function",
      targetId: functionId,
      decision: "allow",
      reason: reason || "owner_status_change",
      traceId,
      eventId: evt.eventId,
    });
    return okResult(updated, [
      { kind: "invalidate_skills", reason: `status:${updated.slug}:${status}` },
      { kind: "refresh_panel", scope: "bots" },
    ]);
  }

  recordFunctionOutcome(
    functionId: string,
    success: boolean,
    note: string,
    actor: string,
  ): DomainResult<{ readonly detail: FunctionDetailView; readonly circuitBroken: boolean }> {
    const res = this.storage.recordFunctionOutcome(functionId, success, note, actor);
    if (!res) return errResult("FUNCTION_NOT_FOUND", `Function not found: ${functionId}`);
    this.storage.appendEvent({
      type: res.circuitBroken ? "function.circuit_broken" : "function.outcome_recorded",
      actor: { kind: "system", id: actor },
      subject: { kind: "function", id: functionId },
      payload: { success, failureStreak: res.detail.failureStreak, circuitBroken: res.circuitBroken, note },
      refs: [{ kind: "function", id: functionId }],
      traceId: nextId("trace"),
    });
    return okResult(res, [
      ...(res.circuitBroken
        ? [{ kind: "invalidate_skills" as const, reason: `circuit_break:${res.detail.slug}` }]
        : []),
      { kind: "refresh_panel", scope: "bots" },
    ]);
  }

  addFunctionCase(
    functionId: string,
    input: {
      readonly kind: FunctionCaseKind;
      readonly sourceKind: FunctionCaseSource;
      readonly sourceRef?: string;
      readonly title: string;
      readonly input?: Record<string, unknown>;
      readonly expectedBehavior: string;
      readonly avoidBehavior?: string;
    },
    actorId: string,
  ): DomainResult<FunctionCaseView> {
    if (!input.title || input.title.trim().length === 0) {
      return errResult("INVALID_CASE_TITLE", "Case title is required");
    }
    const created = this.storage.addFunctionCase(functionId, input, actorId);
    if (!created) return errResult("FUNCTION_NOT_FOUND", `Function not found: ${functionId}`);
    this.storage.appendEvent({
      type: "function.case_added",
      actor: { kind: "human", id: actorId },
      subject: { kind: "function", id: functionId },
      payload: { caseId: created.caseId, kind: created.kind, sourceKind: created.sourceKind, title: created.title },
      refs: [{ kind: "function", id: functionId }, { kind: "case", id: created.caseId }],
      traceId: nextId("trace"),
    });
    return okResult(created, [
      { kind: "invalidate_skills", reason: `case_added:${functionId}` },
      { kind: "refresh_panel", scope: "bots" },
    ]);
  }

  /**
   * Native Dynamic `BOT × 职能` Delegation Engine (replaces hardcoded 8-member `team_*`).
   */
  planDelegation(params: {
    readonly taskSummary: string;
    readonly requiredFunctionSlugs?: readonly string[];
    readonly preferredBotId?: string | null;
    readonly excludeBotIds?: readonly string[];
  }): DomainResult<DelegationPlanResult> {
    if (!params.taskSummary || params.taskSummary.trim().length === 0) {
      return errResult("EMPTY_TASK_SUMMARY", "Task summary is required for dynamic delegation");
    }
    const bots = this.storage.listBots();
    return okResult(planDynamicDelegation({ ...params, bots }));
  }

  // ── M3: Search, 2-Hop Provenance, Memory, Vault Batch, Inject & Push ─────

  writeMemory(input: Parameters<StoragePort["writeMemory"]>[0]): DomainResult<{
    readonly entry: MemoryEntryView;
    readonly deduplicated: boolean;
  }> {
    if (!input.title || input.title.trim().length === 0) {
      return errResult("INVALID_MEMORY_TITLE", "Memory title is required");
    }
    if (!input.body || input.body.trim().length === 0) {
      return errResult("INVALID_MEMORY_BODY", "Memory body is required");
    }
    try {
      const res = this.storage.writeMemory(input);
      if (!res.ok) return errResult(res.code, res.message);
      if (!res.deduplicated) {
        this.storage.appendEvent({
          type: "memory.written",
          actor: { kind: input.createdByKind, id: input.createdById },
          subject: { kind: "memory", id: res.entry.entryId },
          payload: { scopeKind: input.scopeKind, scopeId: input.scopeId, kind: input.kind, aiVisible: res.entry.aiVisible },
          refs: [{ kind: "memory", id: res.entry.entryId }],
          traceId: input.traceId ?? nextId("trace"),
        });
      }
      return okResult(
        { entry: res.entry, deduplicated: res.deduplicated },
        [{ kind: "refresh_panel", scope: "memory" }],
      );
    } catch (err) {
      return errResult("MEMORY_WRITE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listMemories(filter?: Parameters<StoragePort["listMemories"]>[0]): DomainResult<readonly MemoryEntryView[]> {
    return okResult(this.storage.listMemories(filter));
  }

  getMemoryDetail(entryId: string): DomainResult<MemoryEntryView> {
    const m = this.storage.getMemoryDetail(entryId);
    if (!m) return errResult("MEMORY_NOT_FOUND", `Memory not found: ${entryId}`);
    return okResult(m);
  }

  setMemoryAiVisible(entryId: string, aiVisible: boolean, actorId: string): DomainResult<MemoryEntryView> {
    const updated = this.storage.setMemoryAiVisible(entryId, aiVisible);
    if (!updated) return errResult("MEMORY_NOT_FOUND", `Memory not found: ${entryId}`);
    this.storage.appendEvent({
      type: "memory.visibility_changed",
      actor: { kind: "human", id: actorId },
      subject: { kind: "memory", id: entryId },
      payload: { aiVisible },
      refs: [{ kind: "memory", id: entryId }],
      traceId: nextId("trace"),
    });
    return okResult(updated, [{ kind: "refresh_panel", scope: "memory" }]);
  }

  searchFederated(params: {
    readonly query: string;
    readonly caller: "human" | "ai";
    readonly includeCorpus?: boolean;
    readonly scopeKind?: string;
    readonly scopeId?: string;
    readonly limit?: number;
    readonly liveSessionHits?: readonly FederatedSearchHit[];
  }): DomainResult<FederatedSearchResponse> {
    const res = this.storage.searchFederated(params);
    if (!res.ok) return errResult(res.code, res.message);
    return okResult(res.data);
  }

  resolveProvenance2Hop(kind: ProvenanceNodeKind, id: string): DomainResult<ProvenanceGraph> {
    const graph = this.storage.resolveProvenance2Hop(kind, id);
    if (!graph) return errResult("PROVENANCE_NOT_FOUND", `Node not found: ${kind}:${id}`);
    return okResult(graph);
  }

  listVaultDocs(filter?: Parameters<StoragePort["listVaultDocs"]>[0]): DomainResult<readonly VaultDocSummaryView[]> {
    return okResult(this.storage.listVaultDocs(filter));
  }

  getVaultDocDetail(docId: string): DomainResult<VaultDocDetailView> {
    const doc = this.storage.getVaultDocDetail(docId);
    if (!doc) return errResult("VAULT_DOC_NOT_FOUND", `Vault doc not found: ${docId}`);
    return okResult(doc);
  }

  setVaultDocAiVisible(docId: string, aiVisible: boolean, actorId: string): DomainResult<VaultDocDetailView> {
    const updated = this.storage.setVaultDocAiVisible(docId, aiVisible);
    if (!updated) return errResult("VAULT_DOC_NOT_FOUND", `Vault doc not found: ${docId}`);
    this.storage.appendEvent({
      type: "vault.doc_visibility_changed",
      actor: { kind: "human", id: actorId },
      subject: { kind: "vault_doc", id: docId },
      payload: { aiVisible, relPath: updated.relPath },
      refs: [{ kind: "vault_doc", id: docId }],
      traceId: nextId("trace"),
    });
    return okResult(updated, [{ kind: "refresh_panel", scope: "memory" }]);
  }

  listVaultBrokenLinks(): DomainResult<readonly VaultBrokenLinkView[]> {
    return okResult(this.storage.listVaultBrokenLinks());
  }

  ingestVaultBatch(params: Parameters<StoragePort["ingestVaultBatch"]>[0]): DomainResult<VaultImportBatchView> {
    if (!params.sourceLabel || params.sourceLabel.trim().length === 0) {
      return errResult("INVALID_BATCH_LABEL", "Batch source label is required");
    }
    if (!params.files || params.files.length === 0) {
      return errResult("EMPTY_BATCH", "At least one Markdown file is required");
    }
    try {
      const batch = this.storage.ingestVaultBatch(params);
      this.storage.appendEvent({
        type: "vault.batch_ingested",
        actor: { kind: "human", id: params.actorId },
        subject: { kind: "vault_batch", id: batch.batchId },
        payload: { sourceKind: batch.sourceKind, sourceLabel: batch.sourceLabel, fileCount: batch.files.length },
        refs: [{ kind: "vault_batch", id: batch.batchId }],
        traceId: nextId("trace"),
      });
      return okResult(batch, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("VAULT_INGEST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listVaultImportBatches(): DomainResult<readonly VaultImportBatchView[]> {
    return okResult(this.storage.listVaultImportBatches());
  }

  /** Owner / Panel Gate ONLY (NOT exposed on `EngineForTools`). */
  rollbackImportBatch(batchId: string, reason: string, actorId: string): DomainResult<VaultImportBatchView> {
    const rolled = this.storage.rollbackVaultImportBatch(batchId, reason);
    if (!rolled) return errResult("BATCH_ROLLBACK_FAILED", `Batch not found or already rolled back: ${batchId}`);
    const traceId = nextId("trace");
    const evt = this.storage.appendEvent({
      type: "vault.batch_rolled_back",
      actor: { kind: "human", id: actorId },
      subject: { kind: "vault_batch", id: batchId },
      payload: { reason, fileCount: rolled.files.length },
      refs: [{ kind: "vault_batch", id: batchId }],
      traceId,
    });
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "vault.batch.rollback",
      targetKind: "vault_batch",
      targetId: batchId,
      decision: "allow",
      reason: reason || "owner_rollback",
      traceId,
      eventId: evt.eventId,
    });
    return okResult(rolled, [{ kind: "refresh_panel", scope: "memory" }]);
  }

  assembleInjectContext(params: Parameters<StoragePort["assembleInjectContext"]>[0]): DomainResult<InjectContextBundle> {
    const bundle = this.storage.assembleInjectContext(params);
    if (!bundle) return errResult("BOT_NOT_FOUND", `BOT not found: ${params.botId}`);
    return okResult(bundle);
  }

  evaluatePushCandidates(params: Parameters<StoragePort["evaluatePushCandidates"]>[0]): DomainResult<readonly PushCandidate[]> {
    return okResult(this.storage.evaluatePushCandidates(params));
  }

  // ── M4: DecisionHub (Ready-Only), HumanSignalBus & AiTaskWorker ──────────

  proposeEvolutionItem(
    input: Parameters<StoragePort["createProposal"]>[0],
  ): DomainResult<DecisionProposalView> {
    if (!input.title || input.title.trim().length === 0) {
      return errResult("INVALID_PROPOSAL_TITLE", "Proposal title is required");
    }
    if (!input.body || input.body.trim().length === 0) {
      return errResult("INVALID_PROPOSAL_BODY", "Proposal body is required");
    }
    try {
      const created = this.storage.createProposal(input);
      this.storage.appendEvent({
        type: "evolution.proposed",
        actor: { kind: input.proposedBy.startsWith("human:") ? "human" : "worker", id: input.proposedBy },
        subject: { kind: "admission", id: created.proposalId },
        payload: { scopeId: created.scopeId, kind: created.kind, readyState: created.readyState, coldStart: created.coldStart },
        refs: [{ kind: "admission", id: created.proposalId }],
        traceId: nextId("trace"),
      });
      return okResult(created, [{ kind: "refresh_panel", scope: "evolution" }]);
    } catch (err) {
      return errResult("PROPOSAL_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  preflightEvolutionProposal(proposalId: string): DomainResult<DecisionProposalView> {
    const res = this.storage.runPreflightForProposal(proposalId);
    if (!res) return errResult("PROPOSAL_NOT_FOUND", `Proposal not found: ${proposalId}`);
    return okResult(res, [{ kind: "refresh_panel", scope: "evolution" }]);
  }

  getEvolutionProposal(proposalId: string): DomainResult<DecisionProposalView> {
    const p = this.storage.getProposal(proposalId);
    if (!p) return errResult("PROPOSAL_NOT_FOUND", `Proposal not found: ${proposalId}`);
    return okResult(p);
  }

  getEvolutionInbox(): DomainResult<EvolutionInboxView> {
    return okResult(this.storage.getEvolutionInbox());
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). */
  adoptEvolutionProposal(params: {
    readonly proposalId: string;
    readonly editedTitle?: string;
    readonly editedBody?: string;
    readonly note?: string;
    readonly actorId: string;
  }): DomainResult<{
    readonly proposal: DecisionProposalView;
    readonly publishedEntryId: string;
    readonly wasEdited: boolean;
    readonly signalId: string;
    readonly distilledCaseId: string | null;
  }> {
    const res = this.storage.adoptProposal(params);
    if (!res.ok) return errResult(res.code, res.message);
    const traceId = nextId("trace");
    const evt = this.storage.appendEvent({
      type: res.wasEdited ? "evolution.edit_adopted" : "evolution.adopted",
      actor: { kind: "human", id: params.actorId },
      subject: { kind: "admission", id: params.proposalId },
      payload: {
        publishedEntryId: res.publishedEntryId,
        wasEdited: res.wasEdited,
        signalId: res.signalId,
        distilledCaseId: res.distilledCaseId,
      },
      refs: [
        { kind: "admission", id: params.proposalId },
        { kind: "memory", id: res.publishedEntryId },
      ],
      traceId,
    });
    this.storage.appendAudit({
      actorKind: "human",
      actorId: params.actorId,
      action: res.wasEdited ? "evolution.edit_adopt" : "evolution.adopt",
      targetKind: "admission",
      targetId: params.proposalId,
      decision: "allow",
      reason: params.note ?? "human_decision",
      traceId,
      eventId: evt.eventId,
    });
    return okResult(
      {
        proposal: res.proposal,
        publishedEntryId: res.publishedEntryId,
        wasEdited: res.wasEdited,
        signalId: res.signalId,
        distilledCaseId: res.distilledCaseId,
      },
      [
        { kind: "invalidate_skills", reason: `evolution_adopted:${params.proposalId}` },
        { kind: "refresh_panel", scope: "evolution" },
      ],
    );
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). */
  rejectEvolutionProposal(params: {
    readonly proposalId: string;
    readonly reason: string;
    readonly actorId: string;
  }): DomainResult<{
    readonly proposal: DecisionProposalView;
    readonly signalId: string;
    readonly distilledCaseId: string | null;
    readonly downgradeLevel: number;
  }> {
    const res = this.storage.rejectProposal(params);
    if (!res.ok) return errResult(res.code, res.message);
    const traceId = nextId("trace");
    const evt = this.storage.appendEvent({
      type: "evolution.rejected",
      actor: { kind: "human", id: params.actorId },
      subject: { kind: "admission", id: params.proposalId },
      payload: {
        reason: params.reason,
        signalId: res.signalId,
        distilledCaseId: res.distilledCaseId,
        downgradeLevel: res.downgradeLevel,
      },
      refs: [{ kind: "admission", id: params.proposalId }],
      traceId,
    });
    this.storage.appendAudit({
      actorKind: "human",
      actorId: params.actorId,
      action: "evolution.reject",
      targetKind: "admission",
      targetId: params.proposalId,
      decision: "deny",
      reason: params.reason || "human_rejected",
      traceId,
      eventId: evt.eventId,
    });
    return okResult(
      {
        proposal: res.proposal,
        signalId: res.signalId,
        distilledCaseId: res.distilledCaseId,
        downgradeLevel: res.downgradeLevel,
      },
      [{ kind: "refresh_panel", scope: "evolution" }],
    );
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). */
  snoozeEvolutionProposal(params: {
    readonly proposalId: string;
    readonly reason?: string;
    readonly actorId: string;
  }): DomainResult<{ readonly signalId: string; readonly downgradeLevel: number }> {
    const res = this.storage.snoozeProposal(params);
    if (!res.ok) return errResult(res.code, res.message);
    return okResult(
      { signalId: res.signalId, downgradeLevel: res.downgradeLevel },
      [{ kind: "refresh_panel", scope: "evolution" }],
    );
  }

  recordConversationCaseTag(
    params: Parameters<StoragePort["recordConversationCaseTag"]>[0],
  ): DomainResult<{ readonly signalId: string; readonly distilledCaseId: string }> {
    if (!params.title || params.title.trim().length === 0) {
      return errResult("INVALID_TAG_TITLE", "Case tag title is required");
    }
    const res = this.storage.recordConversationCaseTag(params);
    this.storage.appendEvent({
      type: "evolution.case_tagged",
      actor: { kind: "human", id: params.actorId },
      subject: { kind: "case", id: res.distilledCaseId },
      payload: { kind: params.kind, scopeId: params.scopeId, title: params.title },
      refs: [{ kind: "case", id: res.distilledCaseId }],
      traceId: nextId("trace"),
    });
    return okResult(res, [
      { kind: "invalidate_skills", reason: `case_tagged:${res.distilledCaseId}` },
      { kind: "refresh_panel", scope: "evolution" },
    ]);
  }

  enqueueAiTask(params: Parameters<StoragePort["enqueueAiTask"]>[0]): DomainResult<ReturnType<StoragePort["enqueueAiTask"]>> {
    try {
      const task = this.storage.enqueueAiTask(params);
      return okResult(task, [{ kind: "schedule_ai_task", taskId: task.taskId, taskKind: task.kind }]);
    } catch (err) {
      return errResult("AI_TASK_ENQUEUE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listAiTasks(limit?: number): DomainResult<ReturnType<StoragePort["listAiTasks"]>> {
    return okResult(this.storage.listAiTasks(limit));
  }

  leaseNextAiTask(): DomainResult<ReturnType<StoragePort["leaseNextAiTask"]>> {
    return okResult(this.storage.leaseNextAiTask());
  }

  completeAiTask(taskId: string, actualUnits: number, result: Record<string, unknown>): DomainResult<true> {
    this.storage.completeAiTask(taskId, actualUnits, result);
    return okResult(true);
  }

  parkAiTask(taskId: string, reasonCode: string, detail: Record<string, unknown>): DomainResult<true> {
    this.storage.parkAiTask(taskId, reasonCode, detail);
    return okResult(true);
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`): standalone high-risk approval decision. */
  decideHighRiskApproval(params: {
    readonly approvalId: string;
    readonly decision: "approved" | "rejected";
    readonly actorId: string;
    readonly note?: string;
  }): DomainResult<{ readonly approvalId: string; readonly decision: "approved" | "rejected" }> {
    const ok = this.storage.decideHighRiskApproval(params);
    if (!ok) return errResult("APPROVAL_NOT_FOUND", `未找到待处理高风险审批单：${params.approvalId}`);
    this.storage.appendAudit({
      actorKind: "human",
      actorId: params.actorId,
      action: params.decision === "approved" ? "approval.high_risk.approve" : "approval.high_risk.reject",
      targetKind: "approval",
      targetId: params.approvalId,
      decision: params.decision === "approved" ? "allow" : "deny",
      reason: params.note || "high_risk_human_gate",
      traceId: nextId("trace"),
    });
    return okResult(
      { approvalId: params.approvalId, decision: params.decision },
      [{ kind: "refresh_panel", scope: "evolution" }],
    );
  }

  getAnalysisOverview(): DomainResult<AnalysisOverviewView> {
    return okResult(this.storage.getAnalysisOverview());
  }

  pullNextAnalysisBatch(params: {
    readonly groupKind: "vault_analysis" | "corpus_triage" | "corpus_distill";
    readonly batchSize?: number;
    readonly analystSessionUid?: string | null;
  }): DomainResult<{ readonly batch: AnalysisBatchView; readonly items: ReadonlyArray<Record<string, unknown>> }> {
    const out = this.storage.pullNextAnalysisBatch(params);
    return okResult(out, [{ kind: "refresh_panel", scope: "evolution" }]);
  }

  reportAnalysisBatch(
    params: Parameters<StoragePort["reportAnalysisBatch"]>[0],
  ): DomainResult<{
    readonly batch: AnalysisBatchView;
    readonly classificationsSaved: number;
    readonly triageSaved: number;
    readonly proposalsCreated: number;
  }> {
    const res = this.storage.reportAnalysisBatch(params);
    if (!res.ok) return errResult(res.code, res.message);
    this.storage.appendEvent({
      type: "analysis.batch_reported",
      actor: { kind: "worker", id: params.actorId },
      subject: { kind: "analysis_batch", id: res.batch.batchId },
      payload: {
        groupKind: res.batch.groupKind,
        classificationsSaved: res.classificationsSaved,
        triageSaved: res.triageSaved,
        proposalsCreated: res.proposalsCreated,
      },
      refs: [{ kind: "analysis_batch", id: res.batch.batchId }],
      traceId: nextId("trace"),
    });
    return okResult(
      {
        batch: res.batch,
        classificationsSaved: res.classificationsSaved,
        triageSaved: res.triageSaved,
        proposalsCreated: res.proposalsCreated,
      },
      [{ kind: "refresh_panel", scope: "evolution" }],
    );
  }

  // ── M5: External Executors, 6-Layer Policies, Budgets, Backups & Flagship Preset

  listExecutors(): DomainResult<readonly ExecutorView[]> {
    return okResult(this.storage.listExecutors());
  }

  getExecutor(executorId: string): DomainResult<ExecutorView> {
    const e = this.storage.getExecutor(executorId);
    if (!e) return errResult("EXECUTOR_NOT_FOUND", `Executor not found: ${executorId}`);
    return okResult(e);
  }

  upsertExecutor(
    input: Parameters<StoragePort["upsertExecutor"]>[0],
    actorId: string,
  ): DomainResult<ExecutorView> {
    if (!input.name || input.name.trim().length === 0) {
      return errResult("INVALID_EXECUTOR_NAME", "Executor name is required");
    }
    const valid = validateExecutorCommand(input.kind, input.command ?? "");
    if (!valid.ok) {
      return errResult("INVALID_EXECUTOR_COMMAND", valid.reason ?? "Invalid executor command");
    }
    const saved = this.storage.upsertExecutor(input);
    this.storage.appendEvent({
      type: "executor.upserted",
      actor: { kind: "human", id: actorId },
      subject: { kind: "executor", id: saved.executorId },
      payload: { kind: saved.kind, name: saved.name, enabled: saved.enabled, capabilityTier: saved.capabilityTier },
      refs: [{ kind: "executor", id: saved.executorId }],
      traceId: nextId("trace"),
    });
    return okResult(saved, [{ kind: "refresh_panel", scope: "settings" }]);
  }

  recordExecutorProbe(executorId: string, status: ExecutorProbeStatus, detail: string): DomainResult<ExecutorView> {
    const updated = this.storage.updateExecutorProbe(executorId, status, detail);
    if (!updated) return errResult("EXECUTOR_NOT_FOUND", `Executor not found: ${executorId}`);
    return okResult(updated, [{ kind: "refresh_panel", scope: "settings" }]);
  }

  deleteExecutor(executorId: string, actorId: string): DomainResult<{ readonly deleted: boolean }> {
    const deleted = this.storage.deleteExecutor(executorId);
    if (!deleted) return errResult("EXECUTOR_NOT_FOUND", `Executor not found: ${executorId}`);
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "executor.delete",
      targetKind: "executor",
      targetId: executorId,
      decision: "allow",
      reason: "owner_deleted_executor",
      traceId: nextId("trace"),
    });
    return okResult({ deleted: true }, [{ kind: "refresh_panel", scope: "settings" }]);
  }

  listPolicies(): DomainResult<readonly PolicyView[]> {
    return okResult(this.storage.listPolicies());
  }

  createPolicy(
    input: Parameters<StoragePort["createPolicy"]>[0],
  ): DomainResult<PolicyView> {
    if (!input.subjectId.trim() || !input.capability.trim()) {
      return errResult("INVALID_POLICY", "Policy subjectId and capability are required");
    }
    const created = this.storage.createPolicy(input);
    const traceId = nextId("trace");
    const evt = this.storage.appendEvent({
      type: "policy.created",
      actor: { kind: "human", id: input.grantedBy },
      subject: { kind: "policy", id: created.policyId },
      payload: {
        subjectKind: created.subjectKind,
        subjectId: created.subjectId,
        capability: created.capability,
        effect: created.effect,
      },
      refs: [{ kind: "policy", id: created.policyId }],
      traceId,
    });
    this.storage.appendAudit({
      actorKind: "human",
      actorId: input.grantedBy,
      action: "policy.create",
      targetKind: "policy",
      targetId: created.policyId,
      decision: "allow",
      reason: created.reason ?? "owner_policy_grant",
      traceId,
      eventId: evt.eventId,
    });
    return okResult(created, [{ kind: "refresh_panel", scope: "settings" }]);
  }

  revokePolicy(policyId: string, actorId: string, reason?: string): DomainResult<PolicyView> {
    const revoked = this.storage.revokePolicy(policyId, reason);
    if (!revoked) return errResult("POLICY_NOT_FOUND", `Active policy not found: ${policyId}`);
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "policy.revoke",
      targetKind: "policy",
      targetId: policyId,
      decision: "allow",
      reason: reason || "owner_policy_revoke",
      traceId: nextId("trace"),
    });
    return okResult(revoked, [{ kind: "refresh_panel", scope: "settings" }]);
  }

  evaluatePolicy(
    input: SixLayerPolicyInput & {
      readonly auditAction?: string;
      readonly auditTargetKind?: string;
      readonly auditTargetId?: string;
      readonly writeAudit?: boolean;
    },
  ): DomainResult<SixLayerPolicyVerdict> {
    const policies = this.storage.listPolicies();
    const verdict = evaluateSixLayerPolicy(policies, input);
    if (input.writeAudit !== false) {
      this.storage.appendAudit({
        actorKind: input.actorKind,
        actorId: input.actorId,
        action: input.auditAction ?? input.capability,
        targetKind: input.auditTargetKind ?? input.scopeKind,
        targetId: input.auditTargetId ?? input.scopeId,
        decision: verdict.allowed ? "allow" : "deny",
        reason: `[${verdict.layer}] ${verdict.reason}`,
        traceId: nextId("trace"),
      });
    }
    return okResult(verdict);
  }

  requestOutboundApproval(params: {
    readonly executorId: string;
    readonly summary: string;
    readonly requestedBy: string;
  }): DomainResult<{ readonly approvalId: string; readonly status: string }> {
    return okResult(this.storage.createOutboundApproval(params));
  }

  approveOutboundRequest(approvalId: string, actorId: string): DomainResult<{ readonly approved: boolean }> {
    const ok = this.storage.approveOutboundRequest(approvalId, actorId);
    if (!ok) return errResult("APPROVAL_NOT_FOUND", `Pending outbound approval not found: ${approvalId}`);
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "executor.outbound.approve",
      targetKind: "approval",
      targetId: approvalId,
      decision: "allow",
      reason: "layer5_human_gate_approved",
      traceId: nextId("trace"),
    });
    return okResult({ approved: true });
  }

  verifyOutboundApproval(approvalId: string, executorId: string): boolean {
    return this.storage.isOutboundApprovalVerified(approvalId, executorId);
  }

  listAudits(limit?: number): DomainResult<readonly AuditRowView[]> {
    return okResult(this.storage.listAudits(limit));
  }

  listBudgets(): DomainResult<readonly AiBudgetView[]> {
    return okResult(this.storage.listBudgets());
  }

  setBudgetLimit(scope: string, limitUnits: number, actorId: string): DomainResult<AiBudgetView> {
    const updated = this.storage.setBudgetLimit(scope, limitUnits);
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "budget.update",
      targetKind: "budget",
      targetId: updated.scope,
      decision: "allow",
      reason: `limit_units=${updated.limitUnits}`,
      traceId: nextId("trace"),
    });
    return okResult(updated, [{ kind: "refresh_panel", scope: "settings" }]);
  }

  listDeciders(): DomainResult<readonly DeciderView[]> {
    return okResult(this.storage.listDeciders());
  }

  upsertDecider(
    input: Parameters<StoragePort["upsertDecider"]>[0],
    actorId: string,
  ): DomainResult<DeciderView> {
    const cleanKind = input.kind.trim();
    if (!cleanKind || !input.targetRef.trim()) {
      return errResult("INVALID_DECIDER", "决策器用途与目标模型不能为空");
    }
    if (!isValidDeciderKind(cleanKind)) {
      return errResult(
        "INVALID_DECIDER_KIND",
        `不支持的决策器用途「${cleanKind}」，仅允许受控枚举：${DECIDER_KINDS.join(" / ")}`,
      );
    }
    const saved = this.storage.upsertDecider({ ...input, kind: cleanKind });
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "decider.upsert",
      targetKind: "decider",
      targetId: saved.deciderId,
      decision: "allow",
      reason: `${saved.kind}:${saved.targetRef}`,
      traceId: nextId("trace"),
    });
    return okResult(saved, [{ kind: "refresh_panel", scope: "settings" }]);
  }

  async runBackup(actorId: string): Promise<DomainResult<BackupManifestView>> {
    try {
      const manifest = await this.storage.runOnlineBackup();
      const traceId = nextId("trace");
      const evt = this.storage.appendEvent({
        type: "system.backup.completed",
        actor: { kind: "human", id: actorId },
        subject: { kind: "backup", id: manifest.backupId },
        payload: {
          backupId: manifest.backupId,
          fileCount: manifest.files.length,
          totalBytes: manifest.files.reduce((sum, f) => sum + f.sizeBytes, 0),
        },
        refs: [{ kind: "backup", id: manifest.backupId }],
        traceId,
      });
      this.storage.appendAudit({
        actorKind: "human",
        actorId,
        action: "system.backup",
        targetKind: "backup",
        targetId: manifest.backupId,
        decision: "allow",
        reason: `3-db online sqlite.backup (${manifest.files.length} files)`,
        traceId,
        eventId: evt.eventId,
      });
      return okResult(manifest, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("BACKUP_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listBackups(): DomainResult<readonly BackupManifestView[]> {
    return okResult(this.storage.listBackups());
  }

  applyFlagshipPreset(actorId: string): DomainResult<{
    readonly botId: string;
    readonly botName: string;
    readonly functionId: string;
    readonly executorsSeeded: number;
  }> {
    // 1. Ensure flagship BOT exists (`超级肥鱼`)
    let flagship = this.storage.getFlagshipBot();
    if (!flagship) {
      const createdBot = this.storage.createBot(
        {
          name: "超级肥鱼",
          scopeKind: "org",
          scopeId: "org",
          promptContent: FLAGSHIP_BOT_PROMPT,
          whenText: FLAGSHIP_BOT_WHEN,
          expectedText: FLAGSHIP_BOT_EXPECTED,
          avoidText: FLAGSHIP_BOT_AVOID,
        },
        actorId,
      );
      this.storage.setFlagshipBot(createdBot.botId);
      flagship = { botId: createdBot.botId, name: createdBot.name };
    } else {
      const detail = this.storage.getBotDetail(flagship.botId);
      if (detail) {
        this.storage.updateBotVersion(
          flagship.botId,
          {
            promptContent: FLAGSHIP_BOT_PROMPT,
            whenText: FLAGSHIP_BOT_WHEN,
            expectedText: FLAGSHIP_BOT_EXPECTED,
            // Respect irreversible avoid_frozen if already frozen!
            avoidText: detail.avoidFrozen ? detail.currentVersion?.avoidText : FLAGSHIP_BOT_AVOID,
          },
          actorId,
        );
      }
    }

    // 2. Upsert & publish `super-agent-pm` function (`sffunction@1`)
    const parsedPkg = parseFunctionPackage(FLAGSHIP_PM_FUNCTION_PACKAGE);
    if (!parsedPkg.ok) {
      return errResult("INVALID_FLAGSHIP_PRESET", parsedPkg.message);
    }
    const fn = this.storage.importFunctionPackage(parsedPkg.pkg, actorId, true);

    // 3. Mount `super-agent-pm` onto flagship BOT idempotently
    this.storage.mountBotFunction(flagship.botId, fn.functionId, "旗舰默认主脑预设（Super Agent PM）", actorId);

    // 4. Seed default Phase 1/2 external executors if not already present
    const existingKinds = new Set(this.storage.listExecutors().map((e) => e.kind));
    let seeded = 0;
    for (const seed of DEFAULT_EXECUTOR_SEEDS) {
      if (!existingKinds.has(seed.kind)) {
        this.storage.upsertExecutor(seed);
        seeded += 1;
      }
    }

    const traceId = nextId("trace");
    this.storage.appendEvent({
      type: "flagship.preset.applied",
      actor: { kind: "human", id: actorId },
      subject: { kind: "bot", id: flagship.botId },
      payload: { functionId: fn.functionId, executorsSeeded: seeded },
      refs: [
        { kind: "bot", id: flagship.botId },
        { kind: "function", id: fn.functionId },
      ],
      traceId,
    });

    return okResult(
      {
        botId: flagship.botId,
        botName: flagship.name,
        functionId: fn.functionId,
        executorsSeeded: seeded,
      },
      [
        { kind: "invalidate_skills", reason: "flagship_preset_applied" },
        { kind: "refresh_panel", scope: "overview" },
      ],
    );
  }

  close(): void {
    this.storage.close();
  }
}

/**
 * Compile-time narrowed engine ports (`Pick<SuperfishEngine, ...>`).
 * `EngineForTools` physically CANNOT access Human Gates (`freezeAvoid`, `setFlagshipBot`,
 * `transferWriter`, `takeoverWriter`, `setFunctionStatus`), project root mutation, or admin settings.
 */
export type EngineForTools = Pick<
  SuperfishEngine,
  | "getOverview"
  | "getHealth"
  | "getSetting"
  | "listProjects"
  | "getProjectDetail"
  | "addProjectRoot"
  | "createStream"
  | "upsertKeyResult"
  | "patrolProject"
  | "listQuestionTickets"
  | "getQuestionTicket"
  | "escalateQuestionTicket"
  | "resolveQuestionTicket"
  | "readDocContent"
  | "listSessions"
  | "listPresence"
  | "listRooms"
  | "listRoomMessages"
  | "postRoomMessage"
  | "upsertPresence"
  | "listBots"
  | "getBotDetail"
  | "listFunctions"
  | "getFunctionDetail"
  | "exportFunctionPackage"
  | "recordFunctionOutcome"
  | "addFunctionCase"
  | "planDelegation"
  | "writeMemory"
  | "listMemories"
  | "getMemoryDetail"
  | "searchFederated"
  | "resolveProvenance2Hop"
  | "listVaultDocs"
  | "getVaultDocDetail"
  | "listVaultBrokenLinks"
  | "ingestVaultBatch"
  | "assembleInjectContext"
  | "evaluatePushCandidates"
  | "proposeEvolutionItem"
  | "getEvolutionInbox"
  | "recordConversationCaseTag"
  | "getAnalysisOverview"
  | "pullNextAnalysisBatch"
  | "reportAnalysisBatch"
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
  | "addProjectRoot"
  | "removeProjectRoot"
  | "createStream"
  | "updateStreamLeader"
  | "setProjectGovernance"
  | "upsertKeyResult"
  | "deleteKeyResult"
  | "patrolProject"
  | "createQuestionTicket"
  | "listQuestionTickets"
  | "getQuestionTicket"
  | "escalateQuestionTicket"
  | "resolveQuestionTicket"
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
  | "listBots"
  | "getBotDetail"
  | "createBot"
  | "updateBotVersion"
  | "freezeAvoid"
  | "setFlagshipBot"
  | "acquireBotWriter"
  | "transferWriter"
  | "takeoverWriter"
  | "mountBotFunction"
  | "unmountBotFunction"
  | "listFunctions"
  | "getFunctionDetail"
  | "createFunction"
  | "importFunctionPackage"
  | "exportFunctionPackage"
  | "setFunctionStatus"
  | "recordFunctionOutcome"
  | "addFunctionCase"
  | "planDelegation"
  | "writeMemory"
  | "listMemories"
  | "getMemoryDetail"
  | "setMemoryAiVisible"
  | "searchFederated"
  | "resolveProvenance2Hop"
  | "listVaultDocs"
  | "getVaultDocDetail"
  | "setVaultDocAiVisible"
  | "listVaultBrokenLinks"
  | "ingestVaultBatch"
  | "listVaultImportBatches"
  | "rollbackImportBatch"
  | "assembleInjectContext"
  | "evaluatePushCandidates"
  | "proposeEvolutionItem"
  | "preflightEvolutionProposal"
  | "getEvolutionProposal"
  | "getEvolutionInbox"
  | "adoptEvolutionProposal"
  | "rejectEvolutionProposal"
  | "snoozeEvolutionProposal"
  | "recordConversationCaseTag"
  | "decideHighRiskApproval"
  | "getAnalysisOverview"
  | "pullNextAnalysisBatch"
  | "reportAnalysisBatch"
  | "enqueueAiTask"
  | "listAiTasks"
  | "listExecutors"
  | "getExecutor"
  | "upsertExecutor"
  | "recordExecutorProbe"
  | "deleteExecutor"
  | "listPolicies"
  | "createPolicy"
  | "revokePolicy"
  | "evaluatePolicy"
  | "requestOutboundApproval"
  | "approveOutboundRequest"
  | "verifyOutboundApproval"
  | "listAudits"
  | "listBudgets"
  | "setBudgetLimit"
  | "listDeciders"
  | "upsertDecider"
  | "runBackup"
  | "listBackups"
  | "applyFlagshipPreset"
>;

export type EngineForRuntime = Pick<
  SuperfishEngine,
  | "getOverview"
  | "getHealth"
  | "getSetting"
  | "getProjectDetail"
  | "getSessionByHostId"
  | "createQuestionTicket"
  | "getQuestionTicket"
  | "escalateQuestionTicket"
  | "resolveQuestionTicket"
  | "upsertSession"
  | "syncTimelineTree"
  | "upsertPresence"
  | "checkSessionWriteScope"
  | "recordDiskEvidence"
  | "listPublishedFunctionsForSkills"
  | "getFunctionDetail"
  | "acquireBotWriter"
  | "searchFederated"
  | "assembleInjectContext"
>;

export type EngineForWorker = Pick<
  SuperfishEngine,
  | "getOverview"
  | "getHealth"
  | "getSetting"
  | "listFunctions"
  | "getFunctionDetail"
  | "leaseNextAiTask"
  | "completeAiTask"
  | "parkAiTask"
  | "proposeEvolutionItem"
>;
