/**
 * Live transport for the「记忆与原话」workspace.
 * Every function calls the real panel routes through `fetchSuperfish` (base `/superfish/api`).
 * Failures throw `MemoryApiError` carrying the backend code + message; callers never fake success.
 */
import { fetchSuperfish, jsonRequestInit } from "../../api.ts";

export class MemoryApiError extends Error {
  readonly code: string;
  readonly detail?: unknown;

  constructor(message: string, code: string, detail?: unknown) {
    super(message || "请求失败");
    this.name = "MemoryApiError";
    this.code = code || "REQUEST_FAILED";
    this.detail = detail;
  }
}

export function errorMessageOf(cause: unknown): string {
  if (cause instanceof MemoryApiError) {
    return cause.code && !cause.message.includes(cause.code) ? `${cause.message}（${cause.code}）` : cause.message;
  }
  return cause instanceof Error ? cause.message : "请求失败，请稍后重试";
}

export function errorCodeOf(cause: unknown): string {
  return cause instanceof MemoryApiError ? cause.code : "";
}

async function callApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetchSuperfish<T>(path, init);
  if (!res.ok) throw new MemoryApiError(res.message, res.code, res.detailData);
  return res.data;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

/** Query key for vault version routes (kept out of raw template literals). */
const VERSION_DOC_PARAM = "doc" + "Id";

/* ------------------------------------------------------------------ */
/* DTOs (shapes verified against api-memory-library.json)              */
/* ------------------------------------------------------------------ */

export interface MemoryEntryDto {
  readonly entryId: string;
  readonly scopeKind?: string;
  readonly scopeId?: string;
  readonly scopeDisplayName?: string;
  readonly kind?: string;
  readonly title?: string;
  readonly body?: string;
  readonly tags?: readonly string[];
  readonly sourceRefs?: readonly MemorySourceRefDto[];
  readonly aiVisible?: boolean;
  readonly status?: string;
  readonly supersedesEntryId?: string | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly createdByKind?: string;
}

export interface MemorySourceRefDto {
  readonly kind?: string;
  readonly id?: string;
  readonly [key: string]: unknown;
}

export interface CreateMemoryInput {
  readonly scopeKind?: string;
  readonly scopeId?: string;
  readonly kind?: string;
  readonly title: string;
  readonly body: string;
  readonly tags?: readonly string[];
  readonly aiVisible?: boolean;
  readonly supersedesEntryId?: string;
  readonly sourceRefs?: readonly MemorySourceRefDto[];
}

export interface CreateMemoryResult {
  readonly entry: MemoryEntryDto;
  readonly deduplicated?: boolean;
  readonly redactedCount?: number;
  readonly notice?: string;
}

export interface DecisionProposalDto {
  readonly proposalId: string;
  readonly scopeId?: string;
  readonly kind?: string;
  readonly riskTier?: string;
  readonly title?: string;
  readonly body?: string;
  readonly status?: string;
  readonly readyState?: string;
  readonly proposedBy?: string;
  readonly proposedAt?: string;
  readonly storyCard?: {
    readonly headline?: string;
    readonly originStory?: string;
    readonly evidenceBasis?: string;
    readonly proposedTitle?: string;
    readonly proposedBody?: string;
    readonly provenanceKind?: string;
    readonly provenanceId?: string;
  };
  readonly preflight?: {
    readonly snoozed?: boolean;
    readonly blockingReason?: string | null;
  } | null;
  readonly editCount?: number;
  readonly publishedEntryId?: string | null;
}

export interface EvolutionInboxDto {
  readonly ready?: readonly DecisionProposalDto[];
  readonly brewing?: readonly DecisionProposalDto[];
  readonly highRiskApprovals?: readonly unknown[];
}

export interface AdoptProposalInput {
  readonly title?: string;
  readonly body?: string;
  readonly note?: string;
}

export interface AdoptProposalResult {
  readonly proposal?: DecisionProposalDto;
  readonly publishedEntryId?: string;
  readonly wasEdited?: boolean;
}

export interface ProvenanceNodeDto {
  readonly kind?: string;
  readonly id?: string;
  readonly title?: string;
  readonly excerpt?: string;
  readonly timestamp?: string;
  readonly meta?: Record<string, unknown>;
}

export interface ProvenanceEdgeDto {
  readonly rel?: string;
  readonly direction?: string;
  readonly node?: ProvenanceNodeDto;
}

export interface ProvenanceGraphDto {
  readonly root?: ProvenanceNodeDto;
  readonly hop1?: readonly ProvenanceEdgeDto[];
  readonly hop2?: readonly ProvenanceEdgeDto[];
}

export interface VaultDocSummaryDto {
  readonly docId: string;
  readonly relPath: string;
  readonly title: string;
  readonly currentVersion: number;
  readonly presence?: string;
  readonly aiVisible?: boolean;
  readonly brokenLinkCount?: number;
  readonly updatedAt?: string;
}

export interface ReaderItemDto {
  readonly id: string;
  readonly side?: string;
  readonly title?: string;
  readonly category?: string;
  readonly versionLabel?: string;
  readonly directory?: string;
  readonly bodyMarkdown?: string;
  readonly editBodyMarkdown?: string;
  readonly tags?: readonly string[];
  readonly sourceFilePath?: string | null;
  readonly sourceSessionId?: string | null;
  readonly sourceSessionTitle?: string | null;
  readonly provenanceText?: string | null;
  readonly updatedAt?: string;
  readonly canEdit?: boolean;
  readonly version?: number;
  readonly sha256?: string;
  readonly aiVisible?: boolean;
  readonly figureAsset?: "artworkV1" | "artworkV2";
  readonly figureCaption?: string;
}

export interface CreateVaultDocInput {
  readonly title: string;
  readonly relPath: string;
  readonly bodyMarkdown: string;
}

export interface UpdateReaderItemInput {
  readonly bodyMarkdown: string;
  readonly expectedBase: { readonly version?: number; readonly sha256?: string };
}

export interface VaultVersionItemDto {
  readonly version: number;
  readonly versionId?: string;
  readonly sha256?: string;
  readonly createdAt?: string;
}

export interface VaultVersionsDto {
  readonly docId?: string;
  readonly currentVersion?: number;
  readonly currentSha256?: string;
  readonly versions?: readonly VaultVersionItemDto[];
}

export interface VaultVersionContentDto {
  readonly docId?: string;
  readonly version: number;
  readonly content: string;
  readonly sha256?: string;
}

export interface VaultRestoreResultDto {
  readonly docId?: string;
  readonly newVersion: number;
  readonly restoredFromVersion?: number;
  readonly versionCreated?: boolean;
}

export interface BrokenLinkDto {
  readonly linkId: string;
  readonly docId: string;
  readonly docTitle?: string;
  readonly docRelPath?: string;
  readonly lineNo?: number;
  readonly targetRaw: string;
  readonly resolution?: string;
  readonly candidates?: readonly string[];
}

export interface RelinkInput {
  readonly action: "relink" | "write-target";
  readonly docId: string;
  readonly oldTarget: string;
  readonly newTarget?: string;
  readonly baseSha256?: string;
  readonly targetDir?: string;
}

export interface RelinkResultDto {
  readonly docId?: string;
  readonly replacedCount?: number;
  readonly newVersion?: number;
  readonly versionCreated?: boolean;
  readonly relPath?: string;
  readonly created?: boolean;
}

export interface ScribeDraftInput {
  readonly instruction: string;
  readonly currentText?: string;
  readonly mode?: "draft" | "polish";
}

export interface ScribeDraftResult {
  readonly draft: string;
  readonly model?: string;
}

export interface IngestFileInput {
  readonly relPath: string;
  readonly content: string;
  readonly aiVisible?: boolean;
}

export interface IngestInput {
  readonly sourceKind: "feishu" | "markdown" | "folder" | "ai_ingest";
  readonly sourceLabel?: string;
  readonly files: readonly IngestFileInput[];
  readonly strictConflictCheck?: boolean;
  readonly overwriteExisting?: boolean;
}

export interface VaultBatchDto {
  readonly batchId: string;
  readonly sourceKind?: string;
  readonly sourceLabel?: string;
  readonly files?: readonly string[];
  readonly docIds?: readonly string[];
  readonly status?: string;
  readonly createdAt?: string;
  readonly rolledBackAt?: string | null;
  readonly rollbackReason?: string | null;
}

export interface DiskReconcileIssueDto {
  readonly issueId?: string;
  readonly kind?: string;
  readonly code?: string;
  readonly severity?: string;
  readonly targetId?: string;
  readonly relPath?: string;
  readonly detail?: string;
}

export interface MissingVaultDocDto {
  readonly docId: string;
  readonly relPath?: string;
  readonly title?: string;
  readonly currentVersion?: number;
  readonly hasSnapshot?: boolean;
  readonly missingSince?: string | null;
}

export interface ReconcileDto {
  readonly report?: {
    readonly checkedAt?: string;
    readonly vaultRoot?: string;
    readonly vaultRootPresent?: boolean;
    readonly corpusHotPresent?: boolean;
    readonly vaultMissingDocsCount?: number;
    readonly corpusMissingVolumesCount?: number;
    readonly corpusDeletedSourcesCount?: number;
    readonly issues?: readonly DiskReconcileIssueDto[];
  };
  readonly missingVaultDocs?: readonly MissingVaultDocDto[];
}

export interface RestoreMissingDocResult {
  readonly docId?: string;
  readonly relPath?: string;
  readonly restoredVersion?: number;
}

export interface VaultTrashEntryDto {
  readonly trashId: string;
  readonly docId?: string;
  readonly title?: string;
  readonly originalRelPath?: string;
  readonly originalVersion?: number;
  readonly versionCount?: number;
  readonly deletedBy?: string;
  readonly deletedAt?: string;
  readonly reason?: string;
  readonly sizeBytes?: number;
}

export interface PurgeResultDto {
  readonly trashId?: string;
  readonly purgedAt?: string;
  readonly versionCount?: number;
}

export interface CorpusFacetHostDto {
  readonly host: string;
  readonly count?: number;
}
export interface CorpusFacetProjectDto {
  readonly id: string;
  readonly name?: string;
}
export interface CorpusFacetsDto {
  readonly hosts?: readonly CorpusFacetHostDto[];
  readonly projects?: readonly CorpusFacetProjectDto[];
  readonly bots?: readonly { readonly id: string; readonly name?: string }[];
}

export interface CorpusHitDto {
  readonly segmentId: number;
  readonly volumeId?: string;
  readonly loc?: string;
  readonly role?: string;
  readonly occurredAt?: string;
  readonly snippet?: string;
}

export interface CorpusGroupDto {
  readonly sessionId: string;
  readonly host?: string;
  readonly volumeId?: string;
  readonly title?: string;
  readonly hitCount?: number;
  readonly lastEventAt?: string | null;
  readonly sessionUid?: string | null;
  readonly hits?: readonly CorpusHitDto[];
}

export interface CorpusSearchDto {
  readonly items?: readonly CorpusGroupDto[];
  readonly nextCursor?: string | null;
  readonly warnings?: readonly string[];
}

export interface CorpusSegmentDetailDto {
  readonly id: number;
  readonly loc?: string;
  readonly role?: string;
  readonly recordKind?: string;
  readonly occurredAt?: string;
  readonly text: string;
  readonly truncated?: boolean;
}

export interface CorpusTranscriptSegmentDto {
  readonly id: number;
  readonly loc?: string;
  readonly role?: string;
  readonly occurredAt?: string;
  readonly text: string;
}

export interface CorpusTranscriptDto {
  readonly session?: {
    readonly sessionId?: string;
    readonly host?: string;
    readonly volumeId?: string;
    readonly title?: string;
  };
  readonly segments?: readonly CorpusTranscriptSegmentDto[];
  readonly hasMoreBefore?: boolean;
  readonly hasMoreAfter?: boolean;
}

export interface CorpusExcerptResultDto {
  readonly memoryId: string;
  readonly status?: string;
}

export interface GraphNodeDto {
  readonly id: string;
  readonly side?: string;
  readonly kind?: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly preview?: string;
  readonly degree?: number;
  readonly layer?: number;
  readonly distance?: number;
  readonly clusterKey?: string;
  readonly group?: string;
  readonly weight?: number;
  readonly pendingCheck?: boolean;
  readonly readerRef?: string;
  readonly sourceRefs?: readonly unknown[];
  readonly tags?: readonly string[];
  readonly meta?: Record<string, unknown>;
}

export interface GraphEdgeDto {
  readonly id: string;
  readonly side?: string;
  readonly from: string;
  readonly to: string;
  readonly rel?: string;
  readonly weight?: number;
  readonly dashed?: boolean;
}

export interface KnowledgeGraphDto {
  readonly nodes?: readonly GraphNodeDto[];
  readonly edges?: readonly GraphEdgeDto[];
  readonly knowledgeCount?: { readonly docs?: number; readonly links?: number };
  readonly memoryCount?: { readonly memories?: number; readonly skills?: number };
  readonly meta?: {
    readonly truncated?: boolean;
    readonly totalKnowledgeNodes?: number;
    readonly totalMemoryNodes?: number;
    readonly shownKnowledge?: number;
    readonly shownMemory?: number;
  };
}

/* ------------------------------------------------------------------ */
/* Memory + proposals                                                  */
/* ------------------------------------------------------------------ */

export function listMemories(limit = 200): Promise<readonly MemoryEntryDto[]> {
  const safe = Math.max(1, Math.min(200, Math.trunc(limit)));
  return callApi<readonly MemoryEntryDto[]>(`/memories?limit=${safe}`);
}

export function createMemory(input: CreateMemoryInput): Promise<CreateMemoryResult> {
  return callApi<CreateMemoryResult>("/memories", jsonRequestInit(input));
}

export function setMemoryVisibility(entryId: string, aiVisible: boolean): Promise<MemoryEntryDto> {
  return callApi<MemoryEntryDto>(`/memories/${enc(entryId)}/visibility`, jsonRequestInit({ aiVisible }, "PATCH"));
}

export function getEvolutionInbox(): Promise<EvolutionInboxDto> {
  return callApi<EvolutionInboxDto>("/evolution/inbox");
}

export function adoptProposal(proposalId: string, payload: AdoptProposalInput): Promise<AdoptProposalResult> {
  return callApi<AdoptProposalResult>(`/evolution/proposals/${enc(proposalId)}/adopt`, jsonRequestInit(payload));
}

export function snoozeProposal(proposalId: string, reason: string): Promise<unknown> {
  return callApi<unknown>(`/evolution/proposals/${enc(proposalId)}/snooze`, jsonRequestInit({ reason }));
}

export function preflightProposal(proposalId: string): Promise<DecisionProposalDto> {
  return callApi<DecisionProposalDto>(`/evolution/proposals/${enc(proposalId)}/preflight`, jsonRequestInit({}));
}

export function getAdmissionProvenance(proposalId: string): Promise<ProvenanceGraphDto> {
  return callApi<ProvenanceGraphDto>(`/provenance/admission/${enc(proposalId)}`);
}

export function getMemoryProvenance(entryId: string): Promise<ProvenanceGraphDto> {
  return callApi<ProvenanceGraphDto>(`/provenance/memory/${enc(entryId)}`);
}

export function getCorpusProvenance(segmentId: string): Promise<ProvenanceGraphDto> {
  return callApi<ProvenanceGraphDto>(`/provenance/corpus_segment/${enc(segmentId)}`);
}

/* ------------------------------------------------------------------ */
/* Knowledge vault                                                     */
/* ------------------------------------------------------------------ */

export function listVaultDocs(limit = 1000): Promise<readonly VaultDocSummaryDto[]> {
  const safe = Math.max(1, Math.min(2000, Math.trunc(limit)));
  return callApi<readonly VaultDocSummaryDto[]>(`/vault/docs?limit=${safe}`);
}

export function getReaderItem(docId: string): Promise<ReaderItemDto> {
  return callApi<ReaderItemDto>(`/n1/knowledge/items/${enc(`doc:${docId}`)}`);
}

export function createVaultDoc(input: CreateVaultDocInput): Promise<ReaderItemDto> {
  return callApi<ReaderItemDto>("/n1/knowledge/docs", jsonRequestInit(input));
}

export function updateReaderItem(docId: string, input: UpdateReaderItemInput): Promise<ReaderItemDto> {
  return callApi<ReaderItemDto>(`/n1/knowledge/items/${enc(`doc:${docId}`)}`, jsonRequestInit(input, "PUT"));
}

export function getVaultVersions(docId: string): Promise<VaultVersionsDto> {
  return callApi<VaultVersionsDto>(`/n1/knowledge/w3/study/versions?${VERSION_DOC_PARAM}=${enc(docId)}`);
}

export function getVaultVersionContent(docId: string, version: number): Promise<VaultVersionContentDto> {
  return callApi<VaultVersionContentDto>(
    `/n1/knowledge/w3/study/versions/content?${VERSION_DOC_PARAM}=${enc(docId)}&version=${Math.trunc(version)}`,
  );
}

export function restoreVaultVersion(input: {
  readonly docId: string;
  readonly targetVersion: number;
  readonly baseSha256: string;
}): Promise<VaultRestoreResultDto> {
  return callApi<VaultRestoreResultDto>("/n1/knowledge/w3/study/versions/restore", jsonRequestInit(input));
}

export function listBrokenLinks(): Promise<readonly BrokenLinkDto[]> {
  return callApi<readonly BrokenLinkDto[]>("/vault/broken-links");
}

export function relinkVault(input: RelinkInput): Promise<RelinkResultDto> {
  return callApi<RelinkResultDto>("/n1/knowledge/w3/study/relink", jsonRequestInit(input));
}

export function scribeDraft(input: ScribeDraftInput): Promise<ScribeDraftResult> {
  return callApi<ScribeDraftResult>("/n1/knowledge/w3/study/scribe-draft", jsonRequestInit(input));
}

export function ingestVault(input: IngestInput): Promise<VaultBatchDto> {
  return callApi<VaultBatchDto>("/vault/ingest", jsonRequestInit(input));
}

export function listVaultBatches(): Promise<readonly VaultBatchDto[]> {
  return callApi<readonly VaultBatchDto[]>("/vault/batches");
}

export function rollbackVaultBatch(batchId: string, reason = "owner_rollback"): Promise<VaultBatchDto> {
  return callApi<VaultBatchDto>(`/vault/batches/${enc(batchId)}/rollback`, jsonRequestInit({ reason }));
}

export function reconcileStorage(force = true): Promise<ReconcileDto> {
  return callApi<ReconcileDto>(`/storage/reconcile${force ? "?force=1" : ""}`);
}

export function listMissingDocs(): Promise<readonly MissingVaultDocDto[]> {
  return callApi<readonly MissingVaultDocDto[]>("/n1/knowledge/w3/missing-docs");
}

export function restoreMissingDoc(docId: string): Promise<RestoreMissingDocResult> {
  return callApi<RestoreMissingDocResult>(`/n1/knowledge/w3/missing-docs/${enc(docId)}/restore`, jsonRequestInit({}));
}

export function listTrash(): Promise<readonly VaultTrashEntryDto[]> {
  return callApi<readonly VaultTrashEntryDto[]>("/vault/trash");
}

export function restoreTrash(trashId: string): Promise<unknown> {
  return callApi<unknown>(`/vault/trash/${enc(trashId)}/restore`, jsonRequestInit({}));
}

export function purgeTrash(trashId: string, reason = "owner_trash_purge"): Promise<PurgeResultDto> {
  return callApi<PurgeResultDto>(`/vault/trash/${enc(trashId)}/purge`, jsonRequestInit({ confirm: true, reason }));
}

/* ------------------------------------------------------------------ */
/* Corpus + graph                                                      */
/* ------------------------------------------------------------------ */

export function getCorpusFacets(): Promise<CorpusFacetsDto> {
  return callApi<CorpusFacetsDto>("/n1/knowledge/corpus/facets");
}

export function searchCorpus(params: {
  readonly q: string;
  readonly host?: string;
  readonly projectId?: string;
  readonly limit?: number;
}): Promise<CorpusSearchDto> {
  const query = new URLSearchParams();
  query.set("q", params.q);
  if (params.host) query.set("host", params.host);
  if (params.projectId) query.set("projectId", params.projectId);
  query.set("limit", String(Math.max(1, Math.min(100, Math.trunc(params.limit ?? 30)))));
  return callApi<CorpusSearchDto>(`/n1/knowledge/corpus/search?${query.toString()}`);
}

export function getCorpusSegment(params: {
  readonly segmentId: number | string;
  readonly volumeId?: string;
}): Promise<CorpusSegmentDetailDto> {
  const query = new URLSearchParams();
  query.set("segmentId", String(params.segmentId));
  if (params.volumeId) query.set("volumeId", params.volumeId);
  return callApi<CorpusSegmentDetailDto>(`/n1/knowledge/corpus/segment?${query.toString()}`);
}

export function getCorpusTranscript(params: {
  readonly host: string;
  readonly sessionId: string;
  readonly volumeId?: string;
  readonly anchorSegmentId?: number;
  readonly limit?: number;
}): Promise<CorpusTranscriptDto> {
  const query = new URLSearchParams();
  query.set("host", params.host);
  query.set("sessionId", params.sessionId);
  if (params.volumeId) query.set("volumeId", params.volumeId);
  if (params.anchorSegmentId !== undefined) query.set("anchorSegmentId", String(params.anchorSegmentId));
  if (params.limit !== undefined) query.set("limit", String(params.limit));
  return callApi<CorpusTranscriptDto>(`/n1/knowledge/corpus/transcript?${query.toString()}`);
}

export function excerptCorpus(input: {
  readonly segmentId: number;
  readonly text: string;
  readonly title?: string;
  readonly volumeId?: string;
}): Promise<CorpusExcerptResultDto> {
  return callApi<CorpusExcerptResultDto>("/n1/knowledge/corpus/excerpt", jsonRequestInit(input));
}

export function getKnowledgeGraph(params?: {
  readonly kDepth?: string;
  readonly mDepth?: string;
  readonly maxPerSide?: number;
}): Promise<KnowledgeGraphDto> {
  const kDepth = params?.kDepth ?? "all";
  const mDepth = params?.mDepth ?? "all";
  const maxPerSide = Math.max(40, Math.min(800, Math.trunc(params?.maxPerSide ?? 300)));
  return callApi<KnowledgeGraphDto>(
    `/n1/knowledge/graph?kDepth=${enc(kDepth)}&mDepth=${enc(mDepth)}&maxPerSide=${maxPerSide}`,
  );
}
