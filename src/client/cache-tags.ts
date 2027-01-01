/**
 * Stage N1 tag taxonomy — the single source of truth for read tags and
 * write→read invalidation.
 *
 * Every non-GET method of `src/client/stage-n1/api-client.ts` MUST appear in
 * `STAGE_N1_WRITE_INVALIDATION_TAGS` with at least one tag template. A missing
 * entry means a successful write leaves a stale read cache behind; the coverage
 * test (`tests/v3-w24-cache-invalidation.test.ts`) enumerates api-client.ts and
 * fails on any uncovered write.
 *
 * Template placeholders are filled from call-site context by
 * `stageN1WriteInvalidationTags` / `stageN1ReadTags`; an absent placeholder
 * becomes `*` so the invalidation still covers the whole family.
 */

export interface StageN1TagContext {
  readonly projectId?: string;
  readonly outcomeId?: string;
  readonly documentId?: string;
  readonly botId?: string;
}

export const STAGE_N1_READ_TAG_TEMPLATES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // projectClient reads
  listProjects: ["projects"],
  getProject: ["project:{projectId}"],
  listProjectResources: ["project:{projectId}:resources"],
  getExecutorCatalog: ["executor-catalog"],
  listBots: ["bots:options"],
  listProjectSessions: ["project:{projectId}:sessions"],
  listCandidateSessions: ["project:{projectId}:session-candidates"],
  getProjectSettings: ["project:{projectId}:settings"],
  listOutcomes: ["project:{projectId}:outcomes", "outcomes"],

  // knowledgeClient reads
  getKnowledgeGraph: ["knowledge:graph"],
  getKnowledgeTree: ["knowledge:tree", "knowledge:vault"],
  listKnowledgeTags: ["knowledge:tags", "knowledge:vault"],
  listTrashDocs: ["knowledge:trash"],
  checkKnowledgeBrokenLinks: ["knowledge:broken-links"],
  listKnowledgeBatches: ["knowledge:batches"],
  getCorpusFacets: ["knowledge:corpus"],
  listCorpusSessions: ["knowledge:corpus"],
  searchCorpus: ["knowledge:corpus"],
  getCorpusTranscript: ["knowledge:corpus"],
  getCorpusSegment: ["knowledge:corpus"],
  listReaderItems: ["knowledge:vault"],
  getReaderItem: ["knowledge:item:{documentId}", "knowledge:vault"],
  getItemProvenance: ["knowledge:item:{documentId}", "knowledge:vault"],

  // botClient reads
  listBotSummaries: ["bots"],
  getBotDetail: ["bot:{botId}", "bots"],
});

/**
 * Write method → tags whose read caches the write makes stale. Keys are the
 * exact method names on the three clients returned by `createStageN1Clients`.
 */
export const STAGE_N1_WRITE_INVALIDATION_TAGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // ── projectClient writes ──────────────────────────────────────────────────
  createProject: ["projects"],
  renameProject: ["project:{projectId}", "projects"],
  archiveProject: ["project:{projectId}", "projects"],
  deleteProject: ["project:{projectId}", "project:{projectId}:*", "projects"],
  saveProjectGoal: ["project:{projectId}:goal", "project:{projectId}", "projects"],
  bindProjectSessions: [
    "project:{projectId}:sessions",
    "project:{projectId}:session-candidates",
    "project:{projectId}:settings",
    "project:{projectId}:outcomes",
    "project:{projectId}",
    "projects",
  ],
  updateProjectSession: [
    "project:{projectId}:sessions",
    "project:{projectId}:session-candidates",
    "project:{projectId}:settings",
    "project:{projectId}:outcomes",
    "project:{projectId}",
    "projects",
  ],
  unbindProjectSession: [
    "project:{projectId}:sessions",
    "project:{projectId}:session-candidates",
    "project:{projectId}:settings",
    "project:{projectId}:outcomes",
    "project:{projectId}",
    "projects",
  ],
  saveProjectSettings: [
    "project:{projectId}:settings",
    "project:{projectId}:sessions",
    "project:{projectId}:session-candidates",
    "project:{projectId}:outcomes",
    "project:{projectId}",
    "projects",
  ],
  createOutcome: ["project:{projectId}:outcomes", "project:{projectId}", "projects"],
  updateOutcomeRequirement: [
    "outcome:{outcomeId}",
    "outcomes",
    "project:{projectId}:outcomes",
    "project:{projectId}",
    "projects",
  ],
  pushOutcomeAsk: [
    "outcome:{outcomeId}",
    "outcomes",
    "project:{projectId}:outcomes",
    "project:{projectId}",
    "projects",
  ],
  acceptOutcomeVersion: [
    "outcome:{outcomeId}",
    "outcomes",
    "project:{projectId}:outcomes",
    "project:{projectId}",
    "projects",
  ],
  intakeOutcomeVersion: [
    "outcome:{outcomeId}",
    "outcomes",
    "project:{projectId}:outcomes",
    "project:{projectId}",
    "projects",
  ],
  organizeOutcomeGroups: [
    "outcome:{outcomeId}",
    "outcomes",
    "project:{projectId}:outcomes",
    "project:{projectId}",
    "projects",
  ],

  // ── knowledgeClient writes ────────────────────────────────────────────────
  createKnowledgeDoc: ["knowledge:vault", "knowledge:tree", "knowledge:tags", "knowledge:graph", "knowledge:broken-links"],
  createKnowledgeMemory: ["knowledge:vault", "knowledge:tree", "knowledge:tags", "knowledge:graph"],
  setDocumentAiVisible: ["knowledge:item:{documentId}", "knowledge:vault", "knowledge:tree"],
  restoreTrashedDoc: [
    "knowledge:trash",
    "knowledge:vault",
    "knowledge:tree",
    "knowledge:graph",
    "knowledge:broken-links",
    "knowledge:tags",
  ],
  purgeTrashedDoc: ["knowledge:trash", "knowledge:vault"],
  rollbackKnowledgeBatch: [
    "knowledge:batches",
    "knowledge:vault",
    "knowledge:tree",
    "knowledge:graph",
    "knowledge:broken-links",
    "knowledge:tags",
  ],
  rebuildGraphLinks: ["knowledge:graph", "knowledge:broken-links"],
  backfillKnowledgeTags: ["knowledge:tags", "knowledge:vault", "knowledge:tree"],
  excerptCorpusToMemory: ["knowledge:vault", "knowledge:tree", "knowledge:tags", "knowledge:corpus"],
  proposeCorpusResource: ["knowledge:corpus"],
  excerptToMemory: ["knowledge:vault", "knowledge:tree"],
  reviewMemoryItem: ["knowledge:vault", "knowledge:tree", "knowledge:tags"],
  updateReaderDocument: [
    "knowledge:item:{documentId}",
    "knowledge:vault",
    "knowledge:tree",
    "knowledge:graph",
    "knowledge:broken-links",
    "knowledge:tags",
  ],
  trashReaderItem: [
    "knowledge:item:{documentId}",
    "knowledge:vault",
    "knowledge:tree",
    "knowledge:graph",
    "knowledge:broken-links",
    "knowledge:tags",
    "knowledge:trash",
  ],

  // ── botClient writes ─────────────────────────────────────────────────────
  updateBotProfile: ["bot:{botId}", "bots"],
  forgetBotMemory: ["bot:{botId}", "bots"],
});

export const STAGE_N1_READ_METHODS: readonly string[] = Object.freeze(Object.keys(STAGE_N1_READ_TAG_TEMPLATES));
export const STAGE_N1_WRITE_METHODS: readonly string[] = Object.freeze(Object.keys(STAGE_N1_WRITE_INVALIDATION_TAGS));

function fillTagTemplate(template: string, context: StageN1TagContext): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const value = (context as Record<string, unknown>)[key];
    return typeof value === "string" && value.length > 0 ? value : "*";
  });
}

function resolveTagTemplates(
  templates: readonly string[] | undefined,
  context: StageN1TagContext,
): readonly string[] {
  if (!templates || templates.length === 0) return [];
  return [...new Set(templates.map((template) => fillTagTemplate(template, context)))];
}

/** Resolve the read tag list for a stage-n1 GET method (query variants share tags). */
export function stageN1ReadTags(method: string, context: StageN1TagContext = {}): readonly string[] {
  return resolveTagTemplates(STAGE_N1_READ_TAG_TEMPLATES[method], context);
}

/** Resolve the invalidation tag list for a stage-n1 write method. */
export function stageN1WriteInvalidationTags(
  method: string,
  context: StageN1TagContext = {},
  table: Readonly<Record<string, readonly string[]>> = STAGE_N1_WRITE_INVALIDATION_TAGS,
): readonly string[] {
  return resolveTagTemplates(table[method], context);
}

/** True when `method` is a known stage-n1 write with non-empty tag coverage. */
export function isStageN1WriteMethod(method: string): boolean {
  return Object.prototype.hasOwnProperty.call(STAGE_N1_WRITE_INVALIDATION_TAGS, method);
}
