/**
 * W3 项目跟进深化前端客户端。URL 与后端已挂路由一一对应（见 tests/v3-w3-project-*.test.ts）：
 *   GET  /superfish/api/n1/projects/:id/artifact-versions
 *   GET  /superfish/api/n1/projects/:id/artifact-view/:deliveryId
 *   POST /superfish/api/n1/projects/:id/artifact-snapshots
 *   POST /superfish/api/n1/projects/:id/artifact-annotations
 *   POST /superfish/api/n1/projects/:id/artifact-annotations/:annotationId/review
 *   POST /superfish/api/n1/projects/:id/session-quick-create
 *   POST /superfish/api/n1/projects/quick-create
 * 媒体字节走既有 `n1-file-stream`：/superfish/api/n1/file?deliveryId=<deliveryId>（Range 流）。
 */
import type { N1CandidateSession, N1DeviceGroup, N1SessionBindInput, N1SessionBinding } from '../../../shared/stage-n1-contracts.ts';

export type W3PreviewKind = 'text' | 'image' | 'video' | 'audio' | 'spreadsheet' | 'pdf' | 'archive' | 'link' | 'office' | 'fallback' | 'none';

export type W3ArtifactAnchor =
  | { kind: 'text' | 'range'; start: number; end: number }
  | { kind: 'point'; x: number; y: number }
  | { kind: 'time'; seconds: number; endSeconds?: number }
  | { kind: 'table_cell'; sheet: string; cell: string }
  | { kind: 'rect'; x: number; y: number; w: number; h: number }
  | { kind: 'page'; page: number };

export interface W3PreviewPayload {
  kind: W3PreviewKind;
  previewQuality: 'native' | 'metadata_fallback' | 'none';
  notice: string | null;
  format?: string;
  text?: string;
  lineStarts?: number[];
  lineCount?: number;
  byteLength?: number;
  truncated?: boolean;
  language?: string | null;
  headings?: Array<{ depth: number; title: string }>;
  url?: string;
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  pageCount?: number | null;
  title?: string | null;
  sheets?: Array<{ name: string; cells: Array<{ ref: string; value: string | number | boolean | null }> }>;
  entryCount?: number;
  tree?: unknown[];
  host?: string;
  origin?: string;
  protocol?: string;
  paragraphs?: string[];
  note?: string;
  reason?: string;
  fileName?: string;
  sizeBytes?: number;
  sha256?: string;
  mime?: string | null;
}

export interface W3AnnotationView {
  annotationId: string;
  deliveryId: string;
  snapshotSha256: string;
  anchor: W3ArtifactAnchor;
  body: string;
  actor: string;
  createdAt: string;
  verdict: 'pending' | 'confirmed' | 'rejected' | 'iterate' | 'adopted';
  verdictNote: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  adoptedInDeliveryId: string | null;
  attribution: Record<string, unknown> | null;
  adoption: { state: 'open' | 'confirmed' | 'rejected' | 'iterate' | 'adopted'; label: string; adoptedVersionLabel: string | null };
}

export interface W3ArtifactVersionRow {
  deliveryId: string;
  groupId: string;
  versionLabel: string;
  kind: string;
  title: string;
  createdAt: string;
  byBotName: string | null;
  bySessionUid: string | null;
  ordinal: number;
  accepted: boolean;
  snapshot: { snapshotSha256: string; sizeBytes: number } | null;
  previewKind: W3PreviewKind | null;
}

export interface W3OutcomeVersions {
  outcomeId: string;
  outcomeName: string;
  acceptedVersionId: string | null;
  versions: W3ArtifactVersionRow[];
}

export interface W3ArtifactView {
  deliveryId: string;
  outcomeId: string;
  outcomeName: string;
  groupId: string;
  versionLabel: string;
  kind: string;
  title: string;
  summary: string;
  createdAt: string;
  byBotName: string | null;
  bySessionUid: string | null;
  accepted: boolean;
  acceptedVersionId: string | null;
  snapshot: { snapshotSha256: string; originalSha256: string; sizeBytes: number; mtimeMs: number; summary: unknown } | null;
  drift: 'current' | 'changed' | 'missing' | null;
  preview: W3PreviewPayload;
  annotations: W3AnnotationView[];
  adoptedFrom: W3AnnotationView[];
}

export interface W3SessionInfo {
  sessionUid: string;
  hostSessionId: string;
  title: string;
  role: 'pm' | 'leader' | 'worker';
  streamId: string | null;
  membershipId: string;
  presetId: string | null;
  /** Requested per-session execution model (never a global model change). */
  model?: string | null;
  modelSaved?: boolean | null;
  noteSaved?: boolean | null;
  initialPrompt?: 'queued' | 'delivered' | 'failed' | 'unconfirmed' | null;
  /** Partial post-create failures: the session exists, so the UI must not submit creation again. */
  warnings?: string[];
}

export interface W3QuickProjectResult {
  project: { id: string; name: string };
  session: W3SessionInfo | null;
  sessionError: { code: string; message: string } | null;
}

export interface W3QuickSessionInput {
  title: string;
  /** Optional when a project/system default assistant exists; the server validates the final BOT. */
  botId?: string;
  role: 'pm' | 'leader' | 'worker';
  streamId?: string | null;
  cwd?: string | null;
  initialPrompt?: string | null;
  /** Optional per-session execution model; never modifies global defaults. */
  model?: string | null;
  /** Optional agent note; stored by the session rail-note service, never appended to initialPrompt. */
  note?: string | null;
}

export interface W3QuickProjectInput extends W3QuickSessionInput {
  name: string;
  goal?: string;
}

export interface W3SessionNoteInput {
  sessionUid: string;
  body: string;
  title?: string;
  shareWithBot?: boolean;
  syncToLibrary?: boolean;
}

type Envelope<T> = { ok: boolean; data?: T; error?: { code?: string; message?: string } | null };

export interface W3ProjectClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export function artifactStreamUrl(deliveryId: string, baseUrl = '/superfish/api'): string {
  return `${baseUrl.replace(/\/+$/, '')}/n1/file?deliveryId=${encodeURIComponent(deliveryId)}`;
}

export function createW3ProjectClient(options: W3ProjectClientOptions = {}) {
  const prefix = (options.baseUrl ?? '/superfish/api').replace(/\/+$/, '');
  const base = `${prefix}/n1`;
  const fetchImpl: typeof fetch = options.fetchImpl ?? fetch;

  async function request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(base + path, {
        method,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
    } catch (cause) {
      throw new Error('无法连接服务，请检查网络后重试', { cause });
    }
    let payload: Envelope<T> | null = null;
    try { payload = await response.json() as Envelope<T>; } catch { /* below */ }
    if (!response.ok || !payload || payload.ok !== true) {
      const message = payload?.error?.message;
      throw new Error(typeof message === 'string' && message.trim() ? message : `请求失败（HTTP ${response.status}），请稍后重试`);
    }
    if (!('data' in payload)) throw new Error('服务响应缺少数据，请重试');
    return payload.data as T;
  }

  const p = (projectId: string) => `/projects/${encodeURIComponent(projectId)}`;

  return {
    listArtifactVersions: (projectId: string) =>
      request<{ outcomes: W3OutcomeVersions[] }>('GET', `${p(projectId)}/artifact-versions`),
    getArtifactView: (projectId: string, deliveryId: string) =>
      request<W3ArtifactView>('GET', `${p(projectId)}/artifact-view/${encodeURIComponent(deliveryId)}`),
    captureArtifactSnapshot: (projectId: string, deliveryId: string) =>
      request<{ created: boolean }>('POST', `${p(projectId)}/artifact-snapshots`, { deliveryId }),
    addArtifactAnnotation: (projectId: string, deliveryId: string, anchor: W3ArtifactAnchor, body: string) =>
      request<{ item: W3AnnotationView }>('POST', `${p(projectId)}/artifact-annotations`, { deliveryId, anchor, body }),
    reviewArtifactAnnotation: (projectId: string, annotationId: string, input: { verdict: string; note?: string; adoptedInDeliveryId?: string }) =>
      request<{ item: W3AnnotationView }>('POST', `${p(projectId)}/artifact-annotations/${encodeURIComponent(annotationId)}/review`, input),
    quickCreateSession: (projectId: string, input: W3QuickSessionInput) =>
      request<{ session: W3SessionInfo }>('POST', `${p(projectId)}/session-quick-create`, input),
    quickCreateProjectWithSession: (input: W3QuickProjectInput) =>
      request<W3QuickProjectResult>('POST', '/projects/quick-create', input),
    /** Existing /n1 endpoints reused for basic-mode lookup/binding; no parallel route is invented. */
    listCandidateSessions: (projectId: string) =>
      request<N1CandidateSession[]>('GET', `${p(projectId)}/session-candidates`),
    bindProjectSessions: (projectId: string, input: N1SessionBindInput) =>
      request<N1SessionBinding[]>('POST', `${p(projectId)}/sessions`, input),
    /** Existing executor catalog supplies only real host models (never a fabricated list). */
    listExecutorCatalog: () => request<N1DeviceGroup[]>('GET', '/executor-catalog'),
    /** Existing session rail-note service endpoint. */
    addSessionNote: (input: W3SessionNoteInput) =>
      request<{ note: unknown }>('POST', '/rail/notes', input),
  };
}

export type W3ProjectClient = ReturnType<typeof createW3ProjectClient>;
export type W3QuickSessionClient = Pick<W3ProjectClient, 'quickCreateSession' | 'quickCreateProjectWithSession'>
  & Partial<Pick<W3ProjectClient, 'listCandidateSessions' | 'bindProjectSessions' | 'listExecutorCatalog' | 'addSessionNote'>>;
