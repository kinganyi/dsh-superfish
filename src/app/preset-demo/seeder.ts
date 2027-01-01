/**
 * First-run preset demo seeder (idempotent, resumable, honest attribution).
 *
 * Boot contract: must only be called by the host hook AFTER applyFactoryPresetOnFirstRun()
 * has finished (writing settings rows earlier makes the factory probe treat a fresh DB as non-empty).
 * Never touches human gates, never sends initialPrompt, never calls LLMs or external networks.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nextId } from "../../domain/ids.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { AppendAuditParams, AppendEventParams } from "../../domain/storage-port.ts";
import type { SuperfishEngine } from "../../domain/engine.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { N1OutcomeStore } from "../../storage/n1-outcome-store.ts";
import type { LibraryService } from "../library-service.ts";
import { W3ArtifactReviewService } from "../projects/w3-artifact-review-service.ts";
import { parseArtifact } from "../artifacts/parsers/index.ts";
import { SessionNotesService } from "../sidebar-rail/session-notes-service.ts";
import type { N1OutcomeVersion } from "../../shared/stage-n1-contracts.ts";
import { makePdf, makeTrendChartPng, makeWav, makeXlsx, makeZip } from "./media.ts";
import {
  PRESET_ART_ASSETS,
  PRESET_BLANK_PROJECT_KEY,
  PRESET_BLANK_PROJECT_NAME,
  PRESET_BRIEF_MD,
  PRESET_DEMO_PROJECT_KEY,
  PRESET_DEMO_PROJECT_NAME,
  PRESET_GOAL_TITLE,
  PRESET_GOAL_V1,
  PRESET_GOAL_V2,
  PRESET_INTERACTION_MD,
  PRESET_JOURNAL_TXT,
  PRESET_KR_PROPOSALS,
  PRESET_LETTER_HTML,
  PRESET_LIBRARY_ITEMS,
  PRESET_MANUAL_V1_PAGES,
  PRESET_MANUAL_V2_PAGES,
  PRESET_MILESTONE_HEADERS,
  PRESET_MILESTONE_ROWS,
  PRESET_OUTCOME_PLAN,
  PRESET_ROLE_SESSIONS,
  PRESET_SCHEDULE_HEADERS,
  PRESET_SCHEDULE_ROWS,
  PRESET_STORYBOARD_V1,
  PRESET_STORYBOARD_V2,
  PRESET_STREAMS,
  buildArtworkManifest,
  buildScheduleCsv,
  buildWaveCsv,
  type PresetDeliveryFormat,
} from "./content.ts";
import { PRESET_PROMPT_NOTES } from "./prompt-notes.ts";

export const PRESET_DEMO_SETTING_KEY = "preset_demo_v1";
export const PRESET_DEMO_MARKER_VERSION = 1;

const PLUGIN_ACTOR_ID = "preset-demo";
const PLUGIN_RECORDED_BY = "boot:preset-demo";
const PLUGIN_DELEGATION_REF = "factory:preset-demo-v1";

export interface PresetDemoStorage {
  readonly controlDb: SqlDatabase;
  getSetting(key: string): Record<string, unknown> | null;
  setSetting(key: string, value: Record<string, unknown>, updatedBy: string): void;
  appendEvent(params: AppendEventParams): { readonly seq: number; readonly eventId: string; readonly hash: string };
  appendAudit(params: AppendAuditParams): { readonly auditId: string };
}

export type PresetDemoEngine = Pick<
  SuperfishEngine,
  | "listProjects"
  | "getProjectDetail"
  | "createProject"
  | "saveProjectGoal"
  | "createStream"
  | "updateStreamWeight"
  | "listBots"
  | "proposeKeyResult"
  | "listKeyResultProposals"
  | "listProjectMemberships"
>;

export type PresetProvisionResult = {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly sessionUid?: string;
  readonly membershipId?: string;
  readonly [key: string]: unknown;
};

export interface PresetSessionProvisioner {
  provisionProjectRole(params: Record<string, unknown>): Promise<PresetProvisionResult>;
}

export interface PresetDemoLogger {
  info?(message: string): void;
  warn?(message: string): void;
}

export interface PresetDemoPorts {
  readonly storage: PresetDemoStorage;
  readonly engine: PresetDemoEngine;
  readonly dataDir: string;
  /** True only when this boot's applyFactoryPresetOnFirstRun() returned applied === true. */
  readonly factoryApplied?: boolean;
  readonly library?: LibraryService;
  /** Narrow session provisioner; pass SteeringDispatcher directly as sessionProvisioner. */
  readonly sessionProvisioner?: PresetSessionProvisioner;
  /** Optional alias so callers passing steeringDispatcher work without renaming. */
  readonly steeringDispatcher?: PresetSessionProvisioner;
  readonly getSessionController?: () => unknown;
  readonly logger?: PresetDemoLogger;
}

export type PresetDemoCounts = {
  readonly projects: number;
  readonly streams: number;
  readonly outcomes: number;
  readonly deliveries: number;
  readonly libraryItems: number;
  readonly krProposals: number;
  readonly memberships: number;
  readonly promptNotes: number;
};

export type PresetSeedStatus = "done" | "skipped" | "pending_host";

export type PresetSeedReceipt = {
  readonly status: PresetSeedStatus;
  readonly reason?: string;
  readonly step?: string;
  readonly projectId?: string;
  readonly projectKey?: string;
  readonly counts?: PresetDemoCounts;
};

/**
 * Pure trigger rule:
 * - marker.status === "done" -> false;
 * - factoryApplied === true or marker.status === "pending" -> true;
 * - everything else (legacy DB without marker and factoryApplied false) -> false.
 */
export function shouldSeedPresetDemo(args: { factoryApplied: boolean; marker: unknown }): boolean {
  const m = args.marker;
  if (m !== null && m !== undefined && typeof m === "object" && !Array.isArray(m)) {
    const status = (m as Record<string, unknown>).status;
    if (status === "done") return false;
    if (status === "pending") return true;
  }
  return args.factoryApplied === true;
}

const PLUGIN_OPTIONS = {
  actorKind: "plugin" as const,
  attribution: {
    actorKind: "plugin" as const,
    actorId: PLUGIN_ACTOR_ID,
    onBehalfOf: null,
    recordedBy: PLUGIN_RECORDED_BY,
    delegationRef: PLUGIN_DELEGATION_REF,
  },
};

function expectOk<T>(r: DomainResult<T>, label: string): T {
  if (!r.ok) throw new Error(`preset_${label}_failed:${r.code}:${r.message}`);
  return r.data;
}

function readRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function writeFileIfChanged(absPath: string, bytes: Buffer): void {
  mkdirSync(dirname(absPath), { recursive: true });
  if (existsSync(absPath)) {
    try {
      if (readFileSync(absPath).equals(bytes)) return;
    } catch { /* rewrite below */ }
  }
  writeFileSync(absPath, bytes);
}

/** Resolve packaged WebP bytes in both bundled (lib/) and source (src/app/preset-demo/) layouts. */
export function readPresetArtAssetBytes(fileName: string): Buffer {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, "..", "src", "app", "preset-demo", "assets", fileName),
    resolve(moduleDir, "assets", fileName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate);
  }
  throw new Error(`preset_art_asset_missing:${fileName}`);
}

function buildBinaryArtifactBytes(format: PresetDeliveryFormat): Buffer | null {
  switch (format) {
    case "poster-night-webp":
      return readPresetArtAssetBytes(PRESET_ART_ASSETS.night.fileName);
    case "poster-dawn-webp":
      return readPresetArtAssetBytes(PRESET_ART_ASSETS.dawn.fileName);
    case "chart-png":
      return makeTrendChartPng();
    case "manual-v1-pdf":
      return makePdf(contentPages("v1"));
    case "manual-v2-pdf":
      return makePdf(contentPages("v2"));
    case "theme-wav":
      return makeWav(14, 44100);
    case "schedule-xlsx":
      return makeXlsx([
        { name: "分组排期", rows: [PRESET_SCHEDULE_HEADERS, ...PRESET_SCHEDULE_ROWS] },
        { name: "里程碑", rows: [PRESET_MILESTONE_HEADERS, ...PRESET_MILESTONE_ROWS] },
      ]);
    case "kit-zip": {
      const enc = (s: string): Buffer => Buffer.from(s, "utf8");
      const readme = [
        "# 潮汐来信素材包说明",
        "",
        "本包收录特刊主色色卡、海浪曲线采样与版本说明。",
        "所有色值与海报主视觉保持一致。",
      ].join("\n");
      const versionNotes = [
        "版本说明：",
        "第 1 组色卡对应夜汐版主视觉。",
        "第 2 组色卡对应晨潮版主视觉。",
      ].join("\n");
      return makeZip([
        { name: "README.md", data: enc(readme) },
        {
          name: "palette/palette.json",
          data: enc(JSON.stringify({
            sourceType: "owner-created",
            nightTide: ["#4E7A9B", "#BFD3D6", "#F5EBD6", "#C84B38"],
            dawnTide: ["#356E94", "#DDE6E2", "#F8F2E4", "#D65A3F"],
          }, null, 2) + "\n"),
        },
        { name: "motif/wave-curve.csv", data: enc(buildWaveCsv()) },
        { name: "notes/version-notes.txt", data: enc(versionNotes) },
      ]);
    }
    default:
      return null;
  }
}

function contentPages(which: "v1" | "v2") {
  return which === "v1" ? PRESET_MANUAL_V1_PAGES : PRESET_MANUAL_V2_PAGES;
}

function buildTextArtifactBytes(format: PresetDeliveryFormat): Buffer | null {
  const enc = (s: string): Buffer => Buffer.from(s, "utf8");
  switch (format) {
    case "letter-html":
      return enc(PRESET_LETTER_HTML);
    case "interaction-md":
      return enc(PRESET_INTERACTION_MD);
    case "brief-md":
      return enc(PRESET_BRIEF_MD);
    case "storyboard-v1-md":
      return enc(PRESET_STORYBOARD_V1);
    case "storyboard-v2-md":
      return enc(PRESET_STORYBOARD_V2);
    case "schedule-csv":
      return enc(buildScheduleCsv());
    case "manifest-json":
      return enc(JSON.stringify(buildArtworkManifest(), null, 2) + "\n");
    case "journal-txt":
      return enc(PRESET_JOURNAL_TXT);
    default:
      return null;
  }
}

function materializeProjectFiles(rootPath: string): void {
  const written = new Set<string>();
  for (const outcome of PRESET_OUTCOME_PLAN) {
    for (const d of outcome.deliveries ?? []) {
      if (written.has(d.relPath)) continue;
      const bytes = buildBinaryArtifactBytes(d.format) ?? buildTextArtifactBytes(d.format);
      if (!bytes) throw new Error(`preset_missing_builder:${d.format}`);
      const fileName = basename(d.relPath);
      const parsed = parseArtifact(fileName, bytes, bytes.length);
      if (parsed.status !== "ok") {
        throw new Error(`preset_parse_selfcheck_failed:${d.relPath}:${parsed.reason}`);
      }
      const abs = join(rootPath, d.relPath);
      writeFileIfChanged(abs, bytes);
      written.add(d.relPath);
    }
  }
}

type SessionSeat = { readonly role: "pm" | "leader" | "worker"; readonly sessionUid: string };

export async function seedPresetDemoOnFirstRun(ports: PresetDemoPorts): Promise<PresetSeedReceipt> {
  const priorMarker = ports.storage.getSetting(PRESET_DEMO_SETTING_KEY);
  if (!shouldSeedPresetDemo({ factoryApplied: ports.factoryApplied === true, marker: priorMarker })) {
    return { status: "skipped", reason: "not_first_run_or_done" };
  }

  const prior = readRecord(priorMarker);
  const startedAt = typeof prior.startedAt === "string" ? prior.startedAt : new Date().toISOString();
  const savePending = (lastStep: string, extra: Record<string, unknown> = {}): void => {
    ports.storage.setSetting(
      PRESET_DEMO_SETTING_KEY,
      { version: PRESET_DEMO_MARKER_VERSION, status: "pending", startedAt, lastStep, ...extra },
      "factory-preset",
    );
  };
  savePending("init");
  ports.storage.appendAudit({
    actorKind: "plugin",
    actorId: PLUGIN_ACTOR_ID,
    action: "preset.demo_seed_attempt",
    targetKind: "system",
    targetId: "preset-demo:v1",
    decision: "allow",
    reason: `resume=${prior.status === "pending" ? 1 : 0}`,
    traceId: nextId("trace"),
    onBehalfOf: null,
    recordedBy: PLUGIN_RECORDED_BY,
    delegationRef: PLUGIN_DELEGATION_REF,
  });

  // Canonicalize dataDir and project workspace root (safeAbsolute + realpath checks).
  const dataRoot = ensureRealDir(ports.dataDir);
  const rootPath = ensureRealDir(join(dataRoot, "workspaces", "tidal-letter"));

  // S1: blank project + demo project (reuse by key or name).
  const projects = expectOk(ports.engine.listProjects(), "list_projects");
  let blankProj = projects.find((p) => p.key === PRESET_BLANK_PROJECT_KEY) ?? null;
  if (!blankProj) {
    blankProj = expectOk(
      ports.engine.createProject(
        { key: PRESET_BLANK_PROJECT_KEY, name: PRESET_BLANK_PROJECT_NAME, type: "mixed" },
        PLUGIN_ACTOR_ID,
        PLUGIN_OPTIONS,
      ),
      "create_blank_project",
    );
  }
  let demoProj = projects.find((p) => p.key === PRESET_DEMO_PROJECT_KEY || p.name === PRESET_DEMO_PROJECT_NAME) ?? null;
  if (!demoProj) {
    demoProj = expectOk(
      ports.engine.createProject(
        { key: PRESET_DEMO_PROJECT_KEY, name: PRESET_DEMO_PROJECT_NAME, type: "mixed", rootPath },
        PLUGIN_ACTOR_ID,
        PLUGIN_OPTIONS,
      ),
      "create_demo_project",
    );
  }
  const projectId = demoProj.projectId;
  const projectKey = demoProj.key;
  savePending("projects", { projectId, blankProjectId: blankProj.projectId });

  const outcomeStore = new N1OutcomeStore(ports.storage.controlDb);

  // S2: project goal v1 and v2 (only fill missing versions, never overwrite past v2).
  const goalVersion = outcomeStore.projectInfo(projectId).goalVersion;
  if (goalVersion === null || goalVersion < 1) {
    expectOk(
      ports.engine.saveProjectGoal(projectKey, PRESET_GOAL_TITLE, PRESET_GOAL_V1, PLUGIN_ACTOR_ID, PLUGIN_OPTIONS),
      "goal_v1",
    );
    expectOk(
      ports.engine.saveProjectGoal(projectKey, PRESET_GOAL_TITLE, PRESET_GOAL_V2, PLUGIN_ACTOR_ID, PLUGIN_OPTIONS),
      "goal_v2",
    );
  } else if (goalVersion === 1) {
    expectOk(
      ports.engine.saveProjectGoal(projectKey, PRESET_GOAL_TITLE, PRESET_GOAL_V2, PLUGIN_ACTOR_ID, PLUGIN_OPTIONS),
      "goal_v2_resume",
    );
  }

  // S3: three streams with display weights (no leaderBotId on create).
  const streamIds = new Map<string, string>();
  for (const spec of PRESET_STREAMS) {
    let detail = expectOk(ports.engine.getProjectDetail(projectKey), "get_project_detail");
    let stream = detail.streams.find((s) => s.name === spec.name && s.status === "active");
    if (!stream) {
      stream = expectOk(
        ports.engine.createStream({
          projectKey,
          name: spec.name,
          description: spec.description,
          weight: spec.weight,
          actorKind: "plugin",
          actorId: PLUGIN_ACTOR_ID,
          attribution: PLUGIN_OPTIONS.attribution,
        }),
        "create_stream",
      );
    }
    if (stream.progressWeight !== spec.weight) {
      expectOk(
        ports.engine.updateStreamWeight(projectKey, stream.streamId, spec.weight, PLUGIN_ACTOR_ID, PLUGIN_OPTIONS),
        "stream_weight",
      );
    }
    streamIds.set(spec.key, stream.streamId);
  }
  detailCheck(ports, projectKey);
  savePending("streams", { projectId, blankProjectId: blankProj.projectId });

  // S4: materialize deterministic files and packaged watercolor art under project rootPath.
  materializeProjectFiles(rootPath);
  savePending("files", { projectId, blankProjectId: blankProj.projectId });

  // S5: 9 outcome items across pending / running / blocked / review + snapshots outside tx.
  const w3 = new W3ArtifactReviewService({ controlDb: ports.storage.controlDb, dataRoot });
  for (const oSpec of PRESET_OUTCOME_PLAN) {
    const existing = outcomeStore.outcomes({ pid: projectId }).find((x) => x.name === oSpec.name) ?? null;
    let outcomeId: string;
    if (!existing) {
      outcomeId = outcomeStore.insert(projectId, {
        name: oSpec.name,
        spec: oSpec.specLines.join("\n"),
        teamSessionUids: [],
      });
      outcomeStore.addEvent(outcomeId, { kind: "requirement", text: [oSpec.name, "已登记"].join("") });
      if (oSpec.status === "pending") {
        outcomeStore.state(outcomeId, "pending", 0);
      } else if (oSpec.status === "running") {
        const note = oSpec.progressNote ?? "";
        outcomeStore.state(outcomeId, "running", 0, null, note);
        outcomeStore.addEvent(outcomeId, { kind: "progress", text: note });
      } else if (oSpec.status === "blocked") {
        const reason = oSpec.blockReason ?? "";
        outcomeStore.state(outcomeId, "blocked", 0, reason, null);
        outcomeStore.addEvent(outcomeId, { kind: "blocked", text: reason });
      }
    } else {
      outcomeId = existing.id;
    }

    if (oSpec.status === "review") {
      const deliveries = oSpec.deliveries ?? [];
      const fresh = outcomeStore.outcomes({ id: outcomeId })[0];
      const haveIds = new Set((fresh?.versions ?? []).map((v) => v.id));
      for (const d of deliveries) {
        if (haveIds.has(d.id)) continue;
        const version: N1OutcomeVersion = {
          id: d.id,
          groupId: d.groupId,
          versionLabel: d.versionLabel,
          kind: d.deliveryKind,
          title: d.title,
          uri: join(rootPath, d.relPath),
          summary: d.summary,
          bySessionUid: null,
          byHostSessionId: null,
          byBotName: null,
          createdAt: new Date().toISOString(),
        };
        outcomeStore.addVersion(outcomeId, version, "preset");
        outcomeStore.addEvent(outcomeId, {
          kind: "delivery",
          text: ["收到", d.versionLabel, "：", d.title].join(""),
          deliveryId: d.id,
        });
      }
      if (!fresh || fresh.status !== "review") outcomeStore.state(outcomeId, "review", 0);
      // Must run after all synchronous store calls have committed (captureDelivery checks !isTransaction).
      for (const d of deliveries) {
        await w3.ensureSnapshot(projectId, d.id);
      }
    }
  }
  savePending("outcomes", { projectId, blankProjectId: blankProj.projectId });

  // S6: project library items via LibraryService.mutate (idempotent by title).
  const library = ports.library;
  if (!library) {
    savePending("library", { projectId, blankProjectId: blankProj.projectId });
    return { status: "pending_host", step: "library", projectId, projectKey };
  }
  for (const item of PRESET_LIBRARY_ITEMS) {
    const snap = library.snapshot(projectId);
    if (snap.items.some((i) => i.title === item.title && i.state !== "archived")) continue;
    const location = item.locationMode === "relative"
      ? join(rootPath, item.locationValue)
      : item.locationMode === "root"
        ? rootPath
        : item.locationValue;
    await library.mutate({
      action: "save",
      projectId,
      input: {
        kind: item.kind,
        title: item.title,
        location,
        note: item.note,
        environment: item.environment,
      },
    });
  }
  savePending("library_done", { projectId, blankProjectId: blankProj.projectId });

  // S7: three KR proposals as real factory bots (proposed only, never approved).
  const bots = expectOk(ports.engine.listBots(), "list_bots");
  const activeAgents = bots.filter((b) => b.status === "active" && b.kind === "agent");
  const pickBot = (roleKey: string) => {
    const found = activeAgents.find((b) => b.roleKey === roleKey)
      ?? activeAgents.find((b) => b.isFlagship)
      ?? activeAgents[0]
      ?? bots[0];
    if (!found) throw new Error("preset_no_bot_available");
    return found;
  };
  const existingProps = expectOk(ports.engine.listKeyResultProposals(projectKey), "list_kr_props");
  const propTitles = new Set(existingProps.map((p) => p.title));
  for (const kr of PRESET_KR_PROPOSALS) {
    if (propTitles.has(kr.title)) continue;
    const bot = pickBot(kr.botRoleKey);
    expectOk(
      ports.engine.proposeKeyResult({
        projectKey,
        title: kr.title,
        deliverable: kr.deliverable,
        visibleOutcome: kr.visibleOutcome,
        acceptance: kr.acceptance,
        requiredKinds: [...kr.requiredKinds],
        streamId: streamIds.get(kr.streamKey) ?? null,
        ownerBotId: bot.botId,
        rationale: kr.rationale,
        proposedByKind: "bot",
        proposedById: bot.botId,
        actorKind: "bot",
        actorId: bot.botId,
        attribution: {
          actorKind: "bot",
          actorId: bot.botId,
          onBehalfOf: null,
          recordedBy: PLUGIN_RECORDED_BY,
          delegationRef: PLUGIN_DELEGATION_REF,
        },
      }),
      "propose_kr",
    );
  }
  savePending("kr_proposals", { projectId, blankProjectId: blankProj.projectId });

  // S8: real role sessions via SteeringDispatcher.provisionProjectRole (no initialPrompt).
  const controller = ports.getSessionController?.();
  const controllerReady = controller !== null && controller !== undefined
    && typeof (controller as { readonly create?: unknown }).create === "function";
  const provisioner = ports.sessionProvisioner ?? ports.steeringDispatcher;
  if (!controllerReady || !provisioner) {
    savePending("sessions", { projectId, blankProjectId: blankProj.projectId });
    return { status: "pending_host", step: "sessions", projectId, projectKey };
  }

  const flagship = activeAgents.find((b) => b.isFlagship) ?? activeAgents[0] ?? bots[0];
  const pmBot = flagship!;
  const leaderBot = pickBot("designer");
  const workerBot = pickBot("product-manager");
  const roleSpecs = [
    { role: "pm" as const, botId: pmBot.botId, streamId: null as string | null, sessionTitle: PRESET_ROLE_SESSIONS.pmTitle },
    {
      role: "leader" as const,
      botId: leaderBot.botId,
      streamId: streamIds.get(PRESET_ROLE_SESSIONS.leaderStreamKey) ?? null,
      sessionTitle: PRESET_ROLE_SESSIONS.leaderTitle,
    },
    {
      role: "worker" as const,
      botId: workerBot.botId,
      streamId: streamIds.get(PRESET_ROLE_SESSIONS.workerStreamKey) ?? null,
      sessionTitle: PRESET_ROLE_SESSIONS.workerTitle,
    },
  ];

  const resolved: SessionSeat[] = [];
  for (const spec of roleSpecs) {
    const memberships = expectOk(ports.engine.listProjectMemberships(projectId), "list_memberships");
    const seat = memberships.find((m) => {
      if (m.status !== "active" || !m.sessionUid) return false;
      if (spec.role === "pm") return m.role === "pm";
      if (spec.role === "leader") return m.role === "leader" && (m.streamId ?? null) === spec.streamId;
      return m.role === "worker" && m.botId === spec.botId && (m.streamId ?? null) === spec.streamId;
    });
    if (seat && seat.sessionUid) {
      resolved.push({ role: spec.role, sessionUid: seat.sessionUid });
      continue;
    }

    const params: Record<string, unknown> = {
      projectKey,
      projectId,
      botId: spec.botId,
      role: spec.role,
      sessionTitle: spec.sessionTitle,
      ...(spec.streamId ? { streamId: spec.streamId } : {}),
      ...(spec.role === "worker" ? { seatIntent: "new-seat" } : {}),
      actorId: spec.botId,
      actorKind: "bot",
      attribution: {
        actorKind: "bot",
        actorId: spec.botId,
        onBehalfOf: null,
        recordedBy: PLUGIN_RECORDED_BY,
        delegationRef: PLUGIN_DELEGATION_REF,
      },
    };
    let result: PresetProvisionResult;
    try {
      result = await provisioner.provisionProjectRole(params);
    } catch (err) {
      ports.logger?.warn?.(`preset provision threw: ${err instanceof Error ? err.message : String(err)}`);
      savePending("sessions", { projectId, blankProjectId: blankProj.projectId });
      return { status: "pending_host", step: "sessions", projectId, projectKey };
    }
    if (!result || result.ok !== true || typeof result.sessionUid !== "string" || !result.sessionUid) {
      ports.logger?.warn?.(`preset provision deferred: ${String(result?.code ?? "unknown")}`);
      savePending("sessions", { projectId, blankProjectId: blankProj.projectId });
      return { status: "pending_host", step: "sessions", projectId, projectKey };
    }
    resolved.push({ role: spec.role, sessionUid: result.sessionUid });
  }

  // Link running outcome assignees once sessions exist (only while teamSessionUids is empty).
  for (const oSpec of PRESET_OUTCOME_PLAN) {
    if (oSpec.status !== "running" || !oSpec.assignRole) continue;
    const target = resolved.find((s) => s.role === oSpec.assignRole)?.sessionUid;
    if (!target) continue;
    const current = outcomeStore.outcomes({ pid: projectId }).find((x) => x.name === oSpec.name);
    if (current && current.teamSessionUids.length === 0) {
      outcomeStore.updateRequirement(current.id, {
        name: current.name,
        spec: current.spec,
        teamSessionUids: [target],
      });
    }
  }
  savePending("sessions_done", { projectId, blankProjectId: blankProj.projectId });

  // S9: five verbatim prompt notes on the PM session, synced to project library by default.
  const pmSessionUid = resolved.find((s) => s.role === "pm")?.sessionUid;
  if (!pmSessionUid) {
    savePending("notes", { projectId, blankProjectId: blankProj.projectId });
    return { status: "pending_host", step: "notes", projectId, projectKey };
  }
  const notesService = new SessionNotesService({ db: ports.storage.controlDb, library });
  const listed = notesService.listNotes({ sessionUid: pmSessionUid, scope: "project" });
  const noteTitles = new Set(listed.items.map((n) => n.title));
  for (const n of PRESET_PROMPT_NOTES) {
    if (noteTitles.has(n.title)) continue;
    await notesService.createNote({
      sessionUid: pmSessionUid,
      title: n.title,
      body: n.body,
      color: n.color,
      tags: [...n.tags],
      crossProject: true,
      shareWithBot: false,
      syncToLibrary: true,
    });
  }
  const localRows = ports.storage.controlDb.prepare(
    "SELECT title, library_item_id AS itemId FROM sf_rail_session_notes WHERE project_id = ? AND deleted_at IS NULL",
  ).all(projectId) as Array<{ title: string; itemId: string | null }>;
  const sharedRows = ports.storage.controlDb.prepare(
    "SELECT title FROM sf_rail_session_notes WHERE cross_project = 1 AND deleted_at IS NULL AND project_id IS NOT NULL",
  ).all() as Array<{ title: string }>;
  for (const n of PRESET_PROMPT_NOTES) {
    const own = localRows.filter((r) => r.title === n.title);
    if (own.length > 0) {
      if (own.some((r) => !r.itemId)) throw new Error(`preset_note_sync_incomplete:${n.title}`);
      continue;
    }
    // Reused an existing cross-project note with the same title (not duplicated into this project).
    if (!sharedRows.some((r) => r.title === n.title)) {
      throw new Error(`preset_note_sync_incomplete:${n.title}`);
    }
  }

  // S10: done marker + plugin event and audit.
  const counts = computeCounts(ports, library, projectId, projectKey, blankProj.projectId, streamIds);
  const completedAt = new Date().toISOString();
  ports.storage.setSetting(
    PRESET_DEMO_SETTING_KEY,
    {
      version: PRESET_DEMO_MARKER_VERSION,
      status: "done",
      startedAt,
      completedAt,
      projectId,
      projectKey,
      blankProjectId: blankProj.projectId,
      counts,
      lastStep: "done",
    },
    "factory-preset",
  );
  const traceId = nextId("trace");
  const evt = ports.storage.appendEvent({
    type: "preset.demo_seeded",
    actor: { kind: "plugin", id: PLUGIN_ACTOR_ID },
    subject: { kind: "system", id: "preset-demo:v1" },
    payload: {
      version: PRESET_DEMO_MARKER_VERSION,
      projectId,
      projectKey,
      blankProjectId: blankProj.projectId,
      counts: { ...counts },
    },
    refs: [
      { kind: "project", id: projectId },
      { kind: "system", id: "preset-demo:v1" },
    ],
    traceId,
  });
  ports.storage.appendAudit({
    actorKind: "plugin",
    actorId: PLUGIN_ACTOR_ID,
    action: "preset.demo_seeded",
    targetKind: "project",
    targetId: projectId,
    decision: "allow",
    reason: "first_run_preset_completed",
    traceId,
    eventId: evt.eventId,
    onBehalfOf: null,
    recordedBy: PLUGIN_RECORDED_BY,
    delegationRef: PLUGIN_DELEGATION_REF,
  });
  ports.logger?.info?.("preset demo seed completed");
  return { status: "done", projectId, projectKey, counts };
}

function ensureRealDir(path: string): string {
  const full = resolve(path);
  mkdirSync(full, { recursive: true });
  return realpathSync.native(full);
}

function detailCheck(ports: PresetDemoPorts, projectKey: string): void {
  const detail = expectOk(ports.engine.getProjectDetail(projectKey), "verify_streams");
  for (const spec of PRESET_STREAMS) {
    const found = detail.streams.find((s) => s.name === spec.name);
    if (!found || found.progressWeight !== spec.weight) {
      throw new Error(`preset_stream_weight_mismatch:${spec.key}`);
    }
  }
}

function computeCounts(
  ports: PresetDemoPorts,
  library: LibraryService,
  projectId: string,
  projectKey: string,
  blankProjectId: string,
  streamIds: Map<string, string>,
): PresetDemoCounts {
  const allProjects = expectOk(ports.engine.listProjects(), "count_projects");
  const presetProjects = allProjects.filter((p) => p.projectId === projectId || p.projectId === blankProjectId).length;
  const detail = expectOk(ports.engine.getProjectDetail(projectKey), "count_streams");
  const wantedStreamIds = new Set(streamIds.values());
  const streams = detail.streams.filter((s) => s.status === "active" && wantedStreamIds.has(s.streamId)).length;

  const wantedOutcomes = new Set(PRESET_OUTCOME_PLAN.map((o) => o.name));
  const wantedDeliveryIds = new Set(PRESET_OUTCOME_PLAN.flatMap((o) => (o.deliveries ?? []).map((d) => d.id)));
  const items = new N1OutcomeStore(ports.storage.controlDb).outcomes({ pid: projectId })
    .filter((o) => wantedOutcomes.has(o.name));
  const outcomes = items.length;
  const deliveries = items.reduce(
    (sum, o) => sum + o.versions.filter((v) => wantedDeliveryIds.has(v.id)).length,
    0,
  );

  const libTitles = new Set(PRESET_LIBRARY_ITEMS.map((i) => i.title));
  const libraryItems = library.snapshot(projectId).items.filter((i) => libTitles.has(i.title)).length;
  const krTitles = new Set(PRESET_KR_PROPOSALS.map((k) => k.title));
  const krProposals = expectOk(ports.engine.listKeyResultProposals(projectKey), "count_kr").filter((p) =>
    krTitles.has(p.title) && p.status === "proposed",
  ).length;
  const memberships = expectOk(ports.engine.listProjectMemberships(projectId), "count_memberships")
    .filter((m) => m.status === "active" && Boolean(m.sessionUid)).length;
  const noteRow = ports.storage.controlDb.prepare(
    "SELECT COUNT(*) AS c FROM sf_rail_session_notes WHERE project_id = ? AND deleted_at IS NULL",
  ).get(projectId) as { c: number };
  return {
    projects: presetProjects,
    streams,
    outcomes,
    deliveries,
    libraryItems,
    krProposals,
    memberships,
    promptNotes: Number(noteRow.c),
  };
}
