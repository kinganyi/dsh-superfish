/**
 * 作品的真实 HTTP 客户端（S2 作品库，基于已核验的真实接口）。
 *
 * 只调用源码里已确认存在的真实接口（接口字典 `api-field-works-evolution.json`）：
 *  - GET  /superfish/api/projects
 *      项目目录（`projects-routes.ts` → `engine.listProjects()`），字段 `projectId`/`key`/`name`。
 *  - GET  /superfish/api/n1/projects/:id/artifact-versions
 *      各现场成果版本目录（`{ outcomes: W3OutcomeVersions[] }`，按 outcome 聚合依据）。
 *  - GET  /superfish/api/n1/projects/:id/outcomes
 *      成果往来记录（`N1OutcomeItem[]`，含 `events[]` 要求/追问/交付/定稿文本——「来路」侧舱真实原话）。
 *  - GET  /superfish/api/n1/projects/:id/artifact-view/:deliveryId
 *      单版本完整视图（预览 payload、交付说明 summary、提交会话、批注、是否已有不可变快照）。
 *  - POST /superfish/api/n1/projects/:id/artifact-snapshots   body `{ deliveryId }`
 *  - POST /superfish/api/n1/projects/:id/artifact-annotations body `{ deliveryId, anchor, body }`
 *  - POST /superfish/api/n1/outcomes/:outcomeId/accept        body `{ versionId }`（= deliveryId）
 *  - GET  /superfish/api/n1/file?deliveryId=<deliveryId>       已生成快照的原件字节流。
 *
 * 铁律：错误一律抛出带 `code`/`status` 的 `WorksApiError`，绝不伪造列表/成功。
 */
import { requestSuperfishJson } from '../api.ts';
import { artifactStreamUrl } from '../stage-n1/project-follow/w3-client.ts';
import type {
  W3AnnotationView,
  W3ArtifactAnchor,
  W3ArtifactView,
  W3OutcomeVersions,
} from './worksModel.ts';

export interface WorksProject {
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly status: string;
}

export type WorksApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly message: string };

export interface WorksApiOptions {
  readonly fetchImpl?: typeof fetch;
  readonly baseUrl?: string;
}

/** 成果往来记录里的一条真实事件（来自 `N1OutcomeItem.events[]`）。 */
export interface WorksOutcomeEvent {
  readonly id: string;
  readonly kind: string;
  readonly text: string;
  readonly timecodeSec: number | null;
  readonly isRevision: boolean | null;
  readonly deliveryId: string | null;
  readonly createdAt: string | null;
}

/** 单个成果的往来记录（`GET /n1/projects/:id/outcomes` 条目所需子集）。 */
export interface WorksOutcomeRecord {
  readonly id: string;
  readonly name: string;
  readonly spec: string;
  readonly status: string;
  readonly events: readonly WorksOutcomeEvent[];
}

export class WorksApiError extends Error {
  readonly code: string | null;
  readonly status: number | null;

  constructor(message: string, code?: string | null, status?: number | null) {
    super(message);
    this.name = 'WorksApiError';
    this.code = code ?? null;
    this.status = status ?? null;
  }
}

export function isWorksApiError(error: unknown): error is WorksApiError {
  return error instanceof WorksApiError;
}

export interface WorksApi {
  listProjects(): Promise<WorksApiResult<readonly WorksProject[]>>;
  listArtifactVersions(projectId: string): Promise<W3OutcomeVersions[]>;
  listOutcomes(projectId: string): Promise<readonly WorksOutcomeRecord[]>;
  getArtifactView(projectId: string, deliveryId: string): Promise<W3ArtifactView>;
  captureSnapshot(projectId: string, deliveryId: string): Promise<void>;
  addAnnotation(
    projectId: string,
    deliveryId: string,
    anchor: W3ArtifactAnchor,
    body: string,
  ): Promise<W3AnnotationView>;
  acceptVersion(outcomeId: string, versionId: string): Promise<void>;
  streamUrl(deliveryId: string): string;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBooleanOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function normalizeOutcomeRecord(raw: unknown): WorksOutcomeRecord | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = asString(record.id).trim();
  if (!id) return null;
  const eventsRaw = Array.isArray(record.events) ? record.events : [];
  const events: WorksOutcomeEvent[] = [];
  for (const entry of eventsRaw) {
    const ev = asRecord(entry);
    if (!ev) continue;
    const text = asString(ev.text);
    const kind = asString(ev.kind, 'event');
    const eventId = asString(ev.id, `${id}-event-${events.length}`);
    events.push({
      id: eventId,
      kind,
      text,
      timecodeSec: asNumberOrNull(ev.timecodeSec),
      isRevision: asBooleanOrNull(ev.isRevision),
      deliveryId: asStringOrNull(ev.deliveryId),
      createdAt: asStringOrNull(ev.createdAt),
    });
  }
  return {
    id,
    name: asString(record.name),
    spec: asString(record.spec),
    status: asString(record.status),
    events,
  };
}

export function createWorksApi(options: WorksApiOptions = {}): WorksApi {
  const baseUrl = (options.baseUrl ?? '/superfish/api').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl;

  const call = async <T>(
    path: string,
    init: {
      readonly method?: 'GET' | 'POST';
      readonly body?: unknown;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<T> => {
    const result = await requestSuperfishJson<T>(path, {
      baseUrl,
      ...(fetchImpl ? { fetchImpl } : {}),
      method: init.method ?? 'GET',
      ...(init.body !== undefined
        ? {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(init.body),
          }
        : {}),
      timeoutMs: init.timeoutMs ?? 20_000,
    });
    if (!result.ok) {
      if (result.kind === 'envelope') {
        throw new WorksApiError(
          result.envelopeMessage ?? result.message ?? '请求没有成功，请稍后重试',
          result.envelopeCode ?? result.code ?? null,
          result.status,
        );
      }
      if (result.kind === 'timeout') {
        throw new WorksApiError(result.message || '请求超时，请稍后重试', result.code, null);
      }
      if (result.kind === 'invalid_json') {
        throw new WorksApiError(result.message || '服务返回格式异常', result.code, result.status ?? null);
      }
      throw new WorksApiError(result.message || '无法连接服务，请稍后重试', result.code ?? null, null);
    }
    return result.data;
  };

  const projectPath = (projectId: string): string => `/n1/projects/${encodeURIComponent(projectId)}`;

  return {
    async listProjects(): Promise<WorksApiResult<readonly WorksProject[]>> {
      const result = await requestSuperfishJson<readonly unknown[]>('/projects', {
        baseUrl,
        ...(fetchImpl ? { fetchImpl } : {}),
        timeoutMs: 20_000,
      });
      if (!result.ok) {
        const message =
          result.kind === 'envelope'
            ? result.envelopeMessage ?? result.message
            : result.message;
        return { ok: false, message: message || '读取项目列表失败，请稍后重试' };
      }
      const raw = result.data as unknown;
      if (!Array.isArray(raw)) return { ok: false, message: '项目列表响应格式不正确' };
      const projects: WorksProject[] = [];
      for (const entry of raw) {
        const record = asRecord(entry);
        if (!record) continue;
        const projectId = asString(record.projectId).trim();
        if (!projectId) continue;
        const status = asString(record.status, 'active') || 'active';
        if (status === 'archived') continue;
        const rawKey = asString(record.key).trim();
        const rawName = asString(record.name).trim();
        projects.push({
          projectId,
          key: rawKey || projectId,
          name: rawName || projectId,
          status,
        });
      }
      return { ok: true, data: projects };
    },

    async listArtifactVersions(projectId: string): Promise<W3OutcomeVersions[]> {
      const data = await call<{ outcomes?: unknown }>(`${projectPath(projectId)}/artifact-versions`);
      const outcomes = asRecord(data)?.outcomes;
      if (!Array.isArray(outcomes)) {
        throw new WorksApiError('成果版本响应格式不正确', 'INVALID_RESPONSE', null);
      }
      return outcomes as W3OutcomeVersions[];
    },

    async listOutcomes(projectId: string): Promise<readonly WorksOutcomeRecord[]> {
      const data = await call<unknown>(`${projectPath(projectId)}/outcomes`);
      if (!Array.isArray(data)) {
        throw new WorksApiError('成果往来记录响应格式不正确', 'INVALID_RESPONSE', null);
      }
      const records: WorksOutcomeRecord[] = [];
      for (const entry of data) {
        const record = normalizeOutcomeRecord(entry);
        if (record) records.push(record);
      }
      return records;
    },

    async getArtifactView(projectId: string, deliveryId: string): Promise<W3ArtifactView> {
      const data = await call<W3ArtifactView>(
        `${projectPath(projectId)}/artifact-view/${encodeURIComponent(deliveryId)}`,
      );
      const record = asRecord(data);
      if (!record || typeof record.deliveryId !== 'string') {
        throw new WorksApiError('作品预览响应格式不正确', 'INVALID_RESPONSE', null);
      }
      return data;
    },

    async captureSnapshot(projectId: string, deliveryId: string): Promise<void> {
      await call<unknown>(`${projectPath(projectId)}/artifact-snapshots`, {
        method: 'POST',
        body: { deliveryId },
      });
    },

    async addAnnotation(
      projectId: string,
      deliveryId: string,
      anchor: W3ArtifactAnchor,
      body: string,
    ): Promise<W3AnnotationView> {
      const data = await call<{ item?: W3AnnotationView }>(
        `${projectPath(projectId)}/artifact-annotations`,
        {
          method: 'POST',
          body: { deliveryId, anchor, body },
        },
      );
      const item = asRecord(data)?.item as W3AnnotationView | undefined;
      if (!item || typeof item.annotationId !== 'string') {
        throw new WorksApiError('批注响应格式不正确', 'INVALID_RESPONSE', null);
      }
      return item;
    },

    async acceptVersion(outcomeId: string, versionId: string): Promise<void> {
      await call<unknown>(`/n1/outcomes/${encodeURIComponent(outcomeId)}/accept`, {
        method: 'POST',
        body: { versionId },
      });
    },

    streamUrl(deliveryId: string): string {
      return artifactStreamUrl(deliveryId, baseUrl);
    },
  };
}

export { errorMessage as worksErrorMessage };
