/**
 * Collects real selected DSH content and verifiable existing evidence.
 * Reads only the selected sessions through sessionPersistence/sessionQuery;
 * library/outcome/snapshot evidence is best-effort and never fabricated.
 */
import type { SqlDatabase } from "../../../storage/sqlite-engine.ts";
import { redactMetaString } from "../../../domain/redact.ts";
import {
  listHostSessions,
  listWorkspaces,
  observeHostSessionText,
  type HostServices,
  type HostSessionRecord,
  type WorkspaceRecord,
} from "./host-bridge.ts";
import type {
  IntakeEvidence,
  IntakeEvidenceItem,
  IntakeSessionView,
  IntakeWorkspaceView,
} from "./types.ts";

export interface LibrarySnapshotLike {
  readonly items: readonly {
    readonly id?: unknown;
    readonly title?: unknown;
    readonly kind?: unknown;
    readonly state?: unknown;
    readonly location?: unknown;
    readonly currentLocation?: unknown;
  }[];
}

export interface LibraryReadLike {
  snapshot(projectId?: string): LibrarySnapshotLike;
}

export interface CollectedSession {
  readonly info: HostSessionRecord;
  readonly text: string;
  readonly eventCount: number;
}

export interface CollectedSources {
  readonly workspaces: readonly WorkspaceRecord[];
  readonly sessions: readonly CollectedSession[];
  readonly evidence: IntakeEvidence;
  readonly warnings: readonly string[];
}

function nonEmpty(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function isInsidePath(location: string, root: string): boolean {
  const loc = normalizePath(location);
  const base = normalizePath(root);
  if (!loc || !base) return false;
  return loc === base || loc.startsWith(`${base}/`);
}

function cleanTitle(value: unknown, max = 120): string {
  const raw = nonEmpty(value);
  if (!raw) return "";
  try {
    return redactMetaString(raw, max) || raw.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);
  } catch {
    return raw.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);
  }
}

export function toWorkspaceView(ws: WorkspaceRecord, guideWorkspaceId: string | null): IntakeWorkspaceView {
  return {
    id: ws.id,
    title: ws.title,
    path: ws.path,
    sessionIds: [...ws.sessionIds],
    isGuide: guideWorkspaceId !== null && ws.id === guideWorkspaceId,
  };
}

export function toSessionView(session: HostSessionRecord): IntakeSessionView {
  return {
    hostSessionId: session.id,
    title: session.title,
    cwd: session.cwd,
    workspaceId: session.workspaceId,
    updatedAt: session.updatedAt,
    eventCount: session.eventCount,
  };
}

export interface CollectProgressEvent {
  /** Number of selected sessions whose read attempt has finished (success or failure). */
  readonly completed: number;
  readonly total: number;
  readonly sessionId?: string;
  readonly title?: string;
}

export interface CollectInput {
  readonly host: HostServices;
  readonly library: LibraryReadLike | null;
  readonly controlDb: SqlDatabase | null;
  readonly workspaceIds: readonly string[];
  readonly sessionIds: readonly string[];
  readonly guideWorkspaceId: string | null;
  readonly guideSessionId: string | null;
  readonly maxSessions?: number;
  /** Optional SuperFish ledger title lookup (fallback when the host has no title projection). */
  readonly ledgerTitleOf?: (hostSessionId: string) => string | null;
  /** Real per-session completion milestone callback; never timer-driven. */
  readonly onProgress?: (event: CollectProgressEvent) => void | Promise<void>;
}

export interface SessionSelectionResult {
  readonly workspaces: readonly WorkspaceRecord[];
  readonly allWorkspaces: readonly WorkspaceRecord[];
  readonly sessions: readonly HostSessionRecord[];
  readonly selectedIds: readonly string[];
  readonly warnings: readonly string[];
}

/** Resolve the workspace/session selection against live host records (no content reads). */
export async function resolveSelection(input: CollectInput): Promise<SessionSelectionResult> {
  const warnings: string[] = [];
  const allWorkspaces = await listWorkspaces(input.host.workspaceRegistry);
  const allSessions = await listHostSessions(
    input.host,
    allWorkspaces,
    input.ledgerTitleOf ? { ledgerTitleOf: input.ledgerTitleOf } : {},
  );
  const mainSessions = allSessions.filter((s) => {
    if (input.guideSessionId && s.id === input.guideSessionId) return false;
    if (input.guideWorkspaceId && s.workspaceId === input.guideWorkspaceId) return false;
    return true;
  });
  const byId = new Map(mainSessions.map((s) => [s.id, s]));
  const wsById = new Map(allWorkspaces.map((w) => [w.id, w]));
  const chosen = new Set<string>();
  const chosenWorkspaces: WorkspaceRecord[] = [];
  for (const wid of input.workspaceIds) {
    if (input.guideWorkspaceId && wid === input.guideWorkspaceId) {
      warnings.push("新手指引工作区不参与项目归纳，已跳过。");
      continue;
    }
    const ws = wsById.get(wid);
    if (!ws) {
      warnings.push("有选择的工作区已不存在，已跳过。");
      continue;
    }
    chosenWorkspaces.push(ws);
    let added = 0;
    for (const sid of ws.sessionIds) {
      const session = byId.get(sid);
      if (!session) continue;
      if (!chosen.has(sid)) { chosen.add(sid); added += 1; }
    }
    if (added === 0) warnings.push(`工作区「${ws.title}」没有可读取的主会话。`);
  }
  let missing = 0;
  for (const sid of input.sessionIds) {
    if (input.guideSessionId && sid === input.guideSessionId) continue;
    const session = byId.get(sid);
    if (!session) { missing += 1; continue; }
    chosen.add(sid);
  }
  if (missing > 0) warnings.push(`有 ${missing} 个所选会话不在可读取的主会话列表中，已跳过。`);
  const max = Math.max(1, input.maxSessions ?? 30);
  let selectedIds = [...chosen];
  if (selectedIds.length > max) {
    warnings.push(`一次最多归纳 ${max} 个会话，已保留前 ${max} 个。`);
    selectedIds = selectedIds.slice(0, max);
  }
  const sessions = selectedIds.map((id) => byId.get(id)!).filter(Boolean);
  const selectedWorkspaceIds = new Set(chosenWorkspaces.map((w) => w.id));
  for (const s of sessions) if (s.workspaceId) selectedWorkspaceIds.add(s.workspaceId);
  const workspaces = allWorkspaces.filter((w) => selectedWorkspaceIds.has(w.id));
  return { workspaces, allWorkspaces, sessions, selectedIds, warnings };
}

function collectLibraryEvidence(
  library: LibraryReadLike | null,
  workspacePaths: readonly string[],
  warnings: string[],
): IntakeEvidenceItem[] {
  if (!library) return [];
  let snapshot: LibrarySnapshotLike;
  try {
    snapshot = library.snapshot();
  } catch {
    warnings.push("资料列表暂不可读取，未核对已有资料。");
    return [];
  }
  const out: IntakeEvidenceItem[] = [];
  for (const item of snapshot.items ?? []) {
    if (nonEmpty(item.state) !== "active") continue;
    const kind = nonEmpty(item.kind);
    if (!kind || kind === "credential") continue;
    const location = nonEmpty(item.currentLocation) || nonEmpty(item.location);
    if (!location) continue;
    if (!workspacePaths.some((root) => isInsidePath(location, root))) continue;
    const id = nonEmpty(item.id);
    const title = cleanTitle(item.title) || id;
    if (!id || !title) continue;
    out.push({ id, title, kind, location, source: "library" });
    if (out.length >= 20) break;
  }
  return out;
}

function collectOutcomeEvidence(
  controlDb: SqlDatabase | null,
  sessionIds: readonly string[],
  warnings: string[],
): { outcomes: IntakeEvidenceItem[]; snapshots: IntakeEvidenceItem[] } {
  if (!controlDb || sessionIds.length === 0) return { outcomes: [], snapshots: [] };
  const placeholders = sessionIds.map(() => "?").join(",");
  let rows: Record<string, unknown>[] = [];
  try {
    rows = controlDb.prepare(
      `SELECT d.delivery_id, d.outcome_id, d.title, d.kind, d.uri, r.name AS outcome_name,
              CASE WHEN s.delivery_id IS NULL THEN 0 ELSE 1 END AS has_snapshot
       FROM sf_outcome_deliveries d
       JOIN sf_outcome_requests r ON r.outcome_id = d.outcome_id
       LEFT JOIN sf_artifact_snapshots s ON s.delivery_id = d.delivery_id
       WHERE d.by_host_session_id IN (${placeholders})
       ORDER BY d.created_at DESC, d.rowid DESC LIMIT 40`,
    ).all(...sessionIds) as Record<string, unknown>[];
  } catch {
    warnings.push("成果记录暂不可读取，未核对已有成果。");
    return { outcomes: [], snapshots: [] };
  }
  const outcomes: IntakeEvidenceItem[] = [];
  const snapshots: IntakeEvidenceItem[] = [];
  for (const row of rows) {
    const deliveryId = cleanTitle(row.delivery_id, 160);
    if (!deliveryId) continue;
    const title = cleanTitle(row.title) || cleanTitle(row.outcome_name) || deliveryId;
    const outcomeId = cleanTitle(row.outcome_id, 160) || deliveryId;
    const kind = cleanTitle(row.kind, 40) || "file";
    const hasSnapshot = Number(row.has_snapshot) === 1;
    outcomes.push({ id: outcomeId, title, kind, source: "outcome" });
    if (hasSnapshot) snapshots.push({ id: deliveryId, title, kind, source: "snapshot" });
  }
  return { outcomes, snapshots };
}

/** Read content only for the already-selected sessions and attach verified evidence. */
export async function collectSources(input: CollectInput): Promise<CollectedSources> {
  const selection = await resolveSelection(input);
  const warnings = [...selection.warnings];
  const collected: CollectedSession[] = [];
  const total = selection.sessions.length;
  let completed = 0;
  if (input.onProgress) await input.onProgress({ completed: 0, total });
  for (const session of selection.sessions) {
    let observed: { eventCount: number; text: string; readFailed?: boolean };
    try {
      observed = await observeHostSessionText(input.host, session.id, { eventCount: session.eventCount });
    } catch {
      observed = { eventCount: 0, text: "", readFailed: true };
    }
    completed += 1;
    if (observed.readFailed) {
      warnings.push(`会话「${session.title}」读取失败，未纳入本次归纳。`);
    } else {
      collected.push({
        info: session,
        text: observed.text,
        eventCount: observed.eventCount || session.eventCount,
      });
    }
    if (input.onProgress) {
      await input.onProgress({ completed, total, sessionId: session.id, title: session.title });
    }
  }
  const workspacePaths = selection.workspaces.map((w) => w.path).filter(Boolean);
  const materials = collectLibraryEvidence(input.library, workspacePaths, warnings);
  const { outcomes, snapshots } = collectOutcomeEvidence(
    input.controlDb,
    collected.map((s) => s.info.id),
    warnings,
  );
  return {
    workspaces: selection.workspaces,
    sessions: collected,
    evidence: { materials, outcomes, snapshots },
    warnings: [...new Set(warnings)],
  };
}
