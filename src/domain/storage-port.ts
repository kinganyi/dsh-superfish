/**
 * StoragePort: pure domain-facing storage contract implemented by Layer 1 (`src/storage/`).
 * Keeps `src/domain/` 100% free of `node:sqlite`, `node:fs`, and `@deepseek-ai/*`.
 */
import type { StoredEventRow } from "./events-hashchain.ts";
import type {
  DocRecordView,
  PresenceView,
  ProjectDetailView,
  ProjectSummaryView,
  RoomMessageView,
  RoomView,
  SessionView,
  TimelineLinkView,
} from "./projects.ts";
import type { TimelineMeasure } from "./timeline.ts";
import type { DbMigrationHealth, OverviewSummary } from "./types.ts";

export interface AppendEventParams {
  readonly type: string;
  readonly actor: { readonly kind: string; readonly id: string };
  readonly subject: { readonly kind: string; readonly id: string };
  readonly payload: Readonly<Record<string, unknown>>;
  readonly refs: ReadonlyArray<{ readonly kind: string; readonly id: string }>;
  readonly traceId: string;
  readonly causeEventId?: string | null;
}

export interface AppendAuditParams {
  readonly actorKind: string;
  readonly actorId: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly decision: "allow" | "deny";
  readonly reason: string;
  readonly traceId: string;
  readonly eventId?: string | null;
}

export interface CreateProjectInput {
  readonly key: string;
  readonly name: string;
  readonly type: "code" | "content" | "ops" | "mixed";
  readonly contentKind?: "video" | "article" | null;
  readonly rootPath?: string | null;
}

export interface UpsertSessionInput {
  readonly host: string;
  readonly sessionId: string;
  readonly botId?: string | null;
  readonly projectId?: string | null;
  readonly streamId?: string | null;
  readonly parentSessionUid?: string | null;
  readonly cwd?: string | null;
  readonly title?: string | null;
  readonly status?: "opening" | "active" | "idle" | "closed" | "lost";
  readonly closeReason?: string | null;
}

export interface PostRoomMessageInput {
  readonly roomId: string;
  readonly sessionUid?: string | null;
  readonly botId?: string | null;
  readonly actor: string;
  readonly kind?: "broadcast" | "handoff" | "status" | "decision";
  readonly body: string;
  readonly refs?: readonly string[];
}

export interface StoragePort {
  readonly dataDir: string;
  getMigrationHealth(): {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  };
  getOverviewCounts(): OverviewSummary;
  getMemoryHashVectors(): { readonly contentVector?: string; readonly bodyVector?: string };
  iterateAllEvents(): Iterable<StoredEventRow>;
  hasEtlReceipt(): boolean;
  appendEvent(params: AppendEventParams): { readonly seq: number; readonly eventId: string; readonly hash: string };
  appendAudit(params: AppendAuditParams): { readonly auditId: string };
  getSetting(key: string): Record<string, unknown> | null;
  setSetting(key: string, value: Record<string, unknown>, updatedBy: string): void;

  // ── M1: Projects, Goals, Streams, Sessions, Presence, Timelines, Rooms ──
  getFlagshipBot(): { readonly botId: string; readonly name: string } | null;
  listBotsBrief(): ReadonlyArray<{ readonly botId: string; readonly name: string; readonly isFlagship: boolean; readonly status: string }>;
  listProjects(): readonly ProjectSummaryView[];
  getProjectDetail(projectKey: string): ProjectDetailView | null;
  createProject(input: CreateProjectInput): ProjectSummaryView;
  bindProjectRoot(projectKey: string, rootPath: string | null): ProjectSummaryView | null;
  saveProjectGoal(projectKey: string, title: string, content: string, author: string): DocRecordView | null;
  readDocContent(docId: string): { readonly doc: DocRecordView; readonly content: string } | null;
  updateStreamWeight(projectKey: string, streamId: string, weight: number, updatedBy: string): boolean;

  upsertSession(input: UpsertSessionInput): SessionView;
  getSessionByUid(sessionUid: string): SessionView | null;
  getSessionByHostId(host: string, hostSessionId: string): SessionView | null;
  listSessions(filter?: { readonly projectId?: string | null; readonly unassignedOnly?: boolean }): readonly SessionView[];
  claimSessionToProject(sessionUid: string, projectId: string, streamId?: string | null): SessionView | null;
  switchSessionBot(sessionUid: string, botId: string): SessionView | null;
  upsertTimelineLink(params: {
    readonly dshSessionId: string;
    readonly dshTreeId: string;
    readonly treeTitle: string;
    readonly treeCreatedAt?: string | null;
    readonly treeUpdatedAt?: string | null;
    readonly metrics: TimelineMeasure;
  }): TimelineLinkView;

  upsertPresence(params: {
    readonly sessionUid: string;
    readonly writeScopes?: readonly string[];
    readonly activeFiles?: readonly string[];
    readonly status?: "active" | "idle" | "ended";
  }): PresenceView | null;
  getPresenceBySession(sessionUid: string): PresenceView | null;
  listPresence(projectId?: string | null): readonly PresenceView[];

  createRoom(projectId: string | null, name: string, topic: string, createdBy: string): RoomView;
  listRooms(projectId?: string | null): readonly RoomView[];
  postRoomMessage(input: PostRoomMessageInput): RoomMessageView | null;
  listRoomMessages(roomId: string, limit?: number): readonly RoomMessageView[];

  close(): void;
}
